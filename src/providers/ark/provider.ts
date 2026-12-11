import OpenAI from 'openai';
import { Stream } from 'openai/core/streaming';
import type {
  Response as ArkResponse,
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
  Tool,
} from 'openai/resources/responses/responses';
import { OpenAIResponsesModel } from '@openai/agents-openai';
import {
  Usage,
  type ModelRequest,
  type ModelResponse,
  type ModelRetryAdvice,
  type ModelRetryAdviceRequest,
  type ResponseStreamEvent as ModelStreamEvent,
} from '@openai/agents-core';
import { z } from 'zod';
import {
  providerRetryAdvice,
  type FetchPort,
  type ModelSelection,
  type Provider,
  type ProviderModel,
} from '../provider';
import { SharedCatalogFlight } from '../catalog-flight';
import { runSummaryCompaction } from '../compaction';
import type { ModelActivity, ModelUsage } from '../model-events';
import { isProviderError, providerErrorFromCode } from '../provider-error';
import { isAbortFailure, isTimeoutFailure } from '../../shared/abort';
import { retryAfterMs } from '../../shared/net/http-failure';
import {
  ARK_API_BASE_URL,
  ARK_CATALOG_TIMEOUT_MS,
  ARK_CATALOG_TTL_MS,
  ARK_DEFAULT_CONTEXT_WINDOW,
  ARK_REQUEST_TIMEOUT_MS,
  ARK_WEB_SEARCH_MAX_KEYWORDS,
  arkContextWindow,
  buildArkReasoningParam,
  compareArkModels,
  isChatCapableArkModel,
  normalizeArkModelId,
  reasoningProfileForArkModel,
  supportsArkWebSearch,
  type ArkModelMetadata,
} from './ark-constants';
import {
  decodeArkOutputItem,
  encodeArkRequest,
  sanitizeArkAnnotation,
  type ArkToolCodec,
} from './tool-namespace';

export type { FetchPort } from '../provider';

const MAX_RETRY_AFTER_MS = 60_000;

const arkCatalogSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().optional(),
        status: z.string().optional(),
        domain: z.string().optional(),
        context_window: z.number().int().positive().optional(),
        token_limits: z
          .object({
            context_window: z.number().int().positive().optional(),
            max_input_token_length: z.number().int().positive().optional(),
          })
          .optional(),
        effort: z
          .object({
            supported_levels: z.array(z.string()).optional(),
            default_level: z.string().optional(),
          })
          .optional(),
        features: z
          .object({
            thinking: z
              .union([
                z.boolean(),
                z.object({
                  status: z.string().optional(),
                  type: z.string().optional(),
                  types: z.array(z.string()).optional(),
                  supported: z.boolean().optional(),
                }),
              ])
              .optional(),
            tools: z
              .object({
                function_calling: z.boolean().optional(),
                web_search: z.boolean().optional(),
              })
              .optional(),
          })
          .optional(),
        modalities: z
          .object({
            input_modalities: z.array(z.string()).optional(),
            output_modalities: z.array(z.string()).optional(),
          })
          .optional(),
        api_supported: z
          .object({
            responses: z.boolean().optional(),
            chat_completions: z.boolean().optional(),
          })
          .optional(),
      }),
    )
    .default([]),
});

function reportedUsage(
  raw: ArkResponse['usage'] | Record<string, unknown> | undefined,
): ModelUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const canonical = raw as Partial<ModelUsage>;
  if (
    typeof canonical.inputTokens === 'number' &&
    typeof canonical.outputTokens === 'number' &&
    typeof canonical.totalTokens === 'number'
  ) {
    return {
      inputTokens: canonical.inputTokens,
      outputTokens: canonical.outputTokens,
      totalTokens: canonical.totalTokens,
      ...(canonical.cachedInputTokens === undefined
        ? {}
        : { cachedInputTokens: canonical.cachedInputTokens }),
      ...(canonical.reasoningOutputTokens === undefined
        ? {}
        : { reasoningOutputTokens: canonical.reasoningOutputTokens }),
    };
  }
  const usage = raw as Partial<NonNullable<ArkResponse['usage']>>;
  if (
    typeof usage.input_tokens !== 'number' ||
    typeof usage.output_tokens !== 'number' ||
    typeof usage.total_tokens !== 'number'
  ) {
    return null;
  }
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
    ...(usage.input_tokens_details?.cached_tokens === undefined
      ? {}
      : { cachedInputTokens: usage.input_tokens_details.cached_tokens }),
    ...(usage.output_tokens_details?.reasoning_tokens === undefined
      ? {}
      : { reasoningOutputTokens: usage.output_tokens_details.reasoning_tokens }),
  };
}

function isContextLengthError(code?: string | null, message?: string | null): boolean {
  const normalizedCode = (code ?? '').toLowerCase();
  if (
    normalizedCode === 'context_length_exceeded' ||
    normalizedCode === 'contextlengthexceeded' ||
    normalizedCode === 'inputtokensexceedlimit' ||
    normalizedCode === 'invalidparameter.inputtokensexceedlimit'
  ) {
    return true;
  }
  const normalizedMessage = (message ?? '').toLowerCase();
  return (
    normalizedMessage.includes('context_length_exceeded') ||
    normalizedMessage.includes('maximum context length') ||
    normalizedMessage.includes('exceeds the maximum context') ||
    normalizedMessage.includes('input tokens exceed') ||
    normalizedMessage.includes('token limit exceeded')
  );
}

function streamActivity(event: ResponseStreamEvent): ModelActivity | undefined {
  if (event.type === 'response.reasoning_summary_text.delta') {
    return {
      type: 'reasoning_summary_delta',
      key: `${event.item_id}:${event.summary_index}`,
      delta: event.delta,
    };
  }
  if (
    event.type === 'response.reasoning_summary_text.done' ||
    event.type === 'response.reasoning_summary_part.done'
  ) {
    return {
      type: 'reasoning_summary_done',
      key: `${event.item_id}:${event.summary_index}`,
      text: event.type === 'response.reasoning_summary_text.done' ? event.text : event.part.text,
    };
  }
  if (event.type === 'response.reasoning_text.delta') {
    return {
      type: 'reasoning_summary_delta',
      key: `${event.item_id}:content:${event.content_index}`,
      delta: event.delta,
    };
  }
  if (event.type === 'response.reasoning_text.done') {
    return {
      type: 'reasoning_summary_done',
      key: `${event.item_id}:content:${event.content_index}`,
      text: event.text,
    };
  }
  if (
    event.type === 'response.output_item.done' &&
    event.item?.type === 'web_search_call' &&
    event.item.status === 'completed' &&
    typeof event.item.id === 'string' &&
    event.item.id.length > 0
  ) {
    const { status, ...providerData } = event.item;
    return {
      type: 'hosted_tool_done',
      index: event.output_index,
      item: {
        type: 'hosted_tool_call',
        id: event.item.id,
        name: event.item.type,
        status,
        providerData,
      },
    };
  }
  return undefined;
}

function normalizeError(error: unknown, signal?: AbortSignal): never {
  if (isProviderError(error)) throw error;
  if (error instanceof OpenAI.OpenAIError && isProviderError(error.cause)) throw error.cause;
  if (signal?.aborted) throw providerErrorFromCode('ABORTED');
  if (error instanceof OpenAI.APIUserAbortError || isAbortFailure(error))
    throw providerErrorFromCode('ABORTED');
  if (isTimeoutFailure(error))
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'request_transport',
    });
  if (error instanceof OpenAI.APIError) {
    const status = error.status ?? null;
    const rawRetryAfter = retryAfterMs(error.headers?.get('retry-after') ?? null);
    const options = {
      status,
      retryAfterMs: rawRetryAfter === null ? null : Math.min(rawRetryAfter, MAX_RETRY_AFTER_MS),
    };
    if (status === 401) throw providerErrorFromCode('AUTH', options);
    if (status === 403) throw providerErrorFromCode('FORBIDDEN', options);
    if (status === 429) throw providerErrorFromCode('RATE_LIMIT', options);
    if (isContextLengthError(error.code, error.message))
      throw providerErrorFromCode('CONTEXT_LIMIT', options);
    if (status === 413) throw providerErrorFromCode('CONTEXT_LIMIT', options);
    if (status === null || status >= 500) throw providerErrorFromCode('TRANSIENT', options);
    throw providerErrorFromCode('INVALID_RESPONSE', {
      ...options,
      invalidResponseStage: 'request_contract',
    });
  }
  if (error instanceof TypeError) {
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'request_transport',
    });
  }
  throw providerErrorFromCode('INVALID_RESPONSE', {
    invalidResponseStage: 'response_transport',
  });
}

/**
 * Volcengine Ark Responses API model adapter.
 * Uses stateless streaming (`store: false`, `stream: true`) with flattened function tools and
 * Ark-safe reasoning configuration (`reasoning.effort` only, never paired with `thinking`).
 */
class ArkResponsesModel extends OpenAIResponsesModel {
  constructor(
    client: OpenAI,
    private readonly selection: ModelSelection,
    private readonly metadata?: ArkModelMetadata,
  ) {
    super(client, normalizeArkModelId(selection.model));
  }

  private requestData(request: ModelRequest): {
    readonly body: ResponseCreateParamsStreaming;
    readonly codec: ArkToolCodec;
  } {
    const reasoning = buildArkReasoningParam(
      this.selection.model,
      this.selection.reasoningEffort,
      this.metadata,
    );
    const shouldIncludeEncryptedReasoning =
      reasoning !== undefined && reasoning.effort !== 'minimal' && reasoning.effort !== 'none';
    const existingProviderData = { ...request.modelSettings.providerData };
    // Never forward `thinking` on Ark Responses API — Ark rejects `thinking` alongside `reasoning`.
    delete existingProviderData.thinking;
    delete existingProviderData.reasoning;

    const built = this._buildResponsesCreateRequest(
      {
        ...request,
        modelSettings: {
          ...request.modelSettings,
          providerData: {
            ...existingProviderData,
            ...(reasoning ? { reasoning } : {}),
            ...(shouldIncludeEncryptedReasoning
              ? { include: ['reasoning.encrypted_content'] }
              : {}),
            store: false,
          },
        },
      },
      true,
    );

    const body = built.requestData as ResponseCreateParamsStreaming;
    const rawBody = body as unknown as Record<string, unknown>;
    if (Array.isArray(rawBody.include) && rawBody.include.length === 0) {
      delete rawBody.include;
    }
    delete rawBody.prompt_cache_retention;
    delete rawBody.prompt_cache_options;
    delete rawBody.context_management;

    const toolChoice = request.modelSettings.toolChoice;
    const shouldEnableWebSearch =
      (toolChoice === undefined || toolChoice === 'auto') &&
      this.metadata?.supportsWebSearch !== false;
    if (shouldEnableWebSearch) {
      const existingTools = Array.isArray(body.tools) ? body.tools : [];
      const hasWebSearch = existingTools.some(
        (tool) => tool.type === 'web_search' || tool.type === 'web_search_preview',
      );
      if (!hasWebSearch) {
        body.tools = [
          {
            type: 'web_search',
            max_keyword: ARK_WEB_SEARCH_MAX_KEYWORDS,
          } as unknown as Tool,
          ...existingTools,
        ];
      }
    }

    const codec = encodeArkRequest(body);
    return { body, codec };
  }

  override async getResponse(request: ModelRequest): Promise<ModelResponse> {
    for await (const event of this.getStreamedResponse({
      ...request,
      modelSettings: { ...request.modelSettings, preserveRawUsage: true },
    })) {
      if (event.type === 'response_done') {
        const { response } = event;
        return {
          usage: new Usage({
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            totalTokens: response.usage.totalTokens,
            ...(response.usage.requests !== undefined ? { requests: response.usage.requests } : {}),
            ...(response.usage.inputTokensDetails !== undefined
              ? { inputTokensDetails: response.usage.inputTokensDetails }
              : {}),
            ...(response.usage.outputTokensDetails !== undefined
              ? { outputTokensDetails: response.usage.outputTokensDetails }
              : {}),
          }),
          output: response.output,
          responseId: response.id,
          ...(response.requestId ? { requestId: response.requestId } : {}),
          ...(response.providerData !== undefined ? { providerData: response.providerData } : {}),
          ...(response.rawUsage ? { rawUsage: response.rawUsage } : {}),
        };
      }
    }
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'stream_interrupted',
    });
  }

  override async *getStreamedResponse(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
    try {
      for await (const event of super.getStreamedResponse(request)) {
        if (event.type === 'response_done') {
          const { rawUsage, ...response } = event.response;
          const usage = reportedUsage(rawUsage);
          yield {
            ...event,
            response: {
              ...response,
              ...(usage ? { rawUsage: { ...usage } } : {}),
            },
          };
        } else if (event.type === 'model') {
          const activity = streamActivity(event.event as ResponseStreamEvent);
          yield activity ? { type: 'model', event: activity } : event;
        } else {
          yield event;
        }
      }
    } catch (error) {
      normalizeError(error, request.signal);
    }
  }

  override getRetryAdvice(args: ModelRetryAdviceRequest): ModelRetryAdvice | undefined {
    return providerRetryAdvice(args.error) ?? super.getRetryAdvice(args);
  }

  protected override _fetchResponse(request: ModelRequest, stream: false): Promise<ArkResponse>;
  protected override _fetchResponse(
    request: ModelRequest,
    stream: true,
  ): Promise<Stream<ResponseStreamEvent>>;
  protected override async _fetchResponse(
    request: ModelRequest,
    streaming: boolean,
  ): Promise<ArkResponse | Stream<ResponseStreamEvent>> {
    const { body, codec } = this.requestData(request);
    const events = await this.events(body, codec, request.signal);
    if (streaming) return events;
    for await (const event of events) {
      if (event.type === 'response.completed') return event.response;
    }
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'stream_interrupted',
    });
  }

  private async events(
    body: ResponseCreateParamsStreaming,
    codec: ArkToolCodec,
    signal?: AbortSignal,
  ): Promise<Stream<ResponseStreamEvent>> {
    try {
      const source = await this._client.responses.create(body, {
        ...(signal === undefined ? {} : { signal }),
      });
      return new Stream<ResponseStreamEvent>(async function* () {
        const completed = new Map<number, ArkResponse['output'][number]>();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const renew = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = true;
            source.controller.abort();
          }, ARK_REQUEST_TIMEOUT_MS);
        };
        renew();
        try {
          for await (const raw of source) {
            renew();
            if (raw.type === 'error') {
              throw providerErrorFromCode(
                isContextLengthError(raw.code, raw.message) ? 'CONTEXT_LIMIT' : 'TRANSIENT',
                { transientStage: 'upstream_error' },
              );
            }
            const event =
              raw.type === 'response.output_item.added' || raw.type === 'response.output_item.done'
                ? { ...raw, item: decodeArkOutputItem(raw.item, codec) }
                : raw.type === 'response.output_text.annotation.added'
                  ? { ...raw, annotation: sanitizeArkAnnotation(raw.annotation) }
                  : raw;
            if (event.type === 'response.failed') {
              throw providerErrorFromCode(
                isContextLengthError(event.response.error?.code, event.response.error?.message)
                  ? 'CONTEXT_LIMIT'
                  : 'TRANSIENT',
                {
                  transientStage: 'upstream_error',
                  usage: reportedUsage(event.response.usage),
                },
              );
            }
            if (event.type === 'response.incomplete') {
              throw providerErrorFromCode('TRANSIENT', {
                transientStage: 'response_incomplete',
                usage: reportedUsage(event.response.usage),
              });
            }
            if (event.type === 'response.output_item.done') {
              completed.set(event.output_index, event.item);
            }
            if (event.type === 'response.completed') {
              const output = event.response.output.length
                ? event.response.output.map((item) => decodeArkOutputItem(item, codec))
                : [...completed].sort(([a], [b]) => a - b).map(([, item]) => item);
              yield { ...event, response: { ...event.response, output } };
              return;
            }
            yield event;
          }
          throw providerErrorFromCode(signal?.aborted ? 'ABORTED' : 'TRANSIENT', {
            transientStage: timedOut ? 'stream_idle_timeout' : 'stream_interrupted',
          });
        } catch (error) {
          if (timedOut) {
            throw providerErrorFromCode('TRANSIENT', {
              transientStage: 'stream_idle_timeout',
            });
          }
          if (signal?.aborted) throw providerErrorFromCode('ABORTED');
          normalizeError(error, signal);
        } finally {
          clearTimeout(timer);
          source.controller.abort();
        }
      }, source.controller);
    } catch (error) {
      return normalizeError(error, signal);
    }
  }
}

export class ArkProvider implements Provider {
  private catalog: {
    readonly apiKey: string;
    readonly at: number;
    readonly models: readonly ProviderModel[];
    readonly metadataById: ReadonlyMap<string, ArkModelMetadata>;
  } | null = null;
  private readonly catalogFlight = new SharedCatalogFlight<readonly ProviderModel[]>();

  constructor(
    private readonly credentials: {
      getApiKey(): Promise<string | undefined>;
    },
    private readonly fetchPort: FetchPort = (input, init) => globalThis.fetch(input, init),
  ) {}

  private client(apiKey?: string): OpenAI {
    return new OpenAI({
      apiKey: async () => {
        const key = (apiKey ?? (await this.credentials.getApiKey()))?.trim();
        if (!key) throw providerErrorFromCode('AUTH');
        return key;
      },
      baseURL: ARK_API_BASE_URL,
      dangerouslyAllowBrowser: true,
      maxRetries: 0,
      timeout: ARK_REQUEST_TIMEOUT_MS,
      fetch: async (input, init) => {
        const response = await this.fetchPort(input, init);
        if (response.status === 401) {
          const authHeader = new Headers(init?.headers).get('Authorization') ?? '';
          const usedKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
          if (usedKey && this.catalog?.apiKey === usedKey) {
            this.catalog = null;
          }
        }
        return response;
      },
    });
  }

  async getModel(selection: ModelSelection): Promise<ArkResponsesModel> {
    const modelId = normalizeArkModelId(selection.model);
    if (!modelId) {
      throw providerErrorFromCode('INVALID_RESPONSE', {
        invalidResponseStage: 'request_contract',
      });
    }
    const metadata = this.catalog?.metadataById.get(modelId);
    return new ArkResponsesModel(this.client(), selection, metadata);
  }

  async listModels(signal: AbortSignal): Promise<readonly ProviderModel[]> {
    try {
      signal.throwIfAborted();
      const apiKey = (await this.credentials.getApiKey())?.trim();
      if (!apiKey) throw providerErrorFromCode('AUTH');
      if (this.catalog?.apiKey === apiKey && Date.now() - this.catalog.at < ARK_CATALOG_TTL_MS) {
        return this.catalog.models;
      }
      return await this.catalogFlight.run(
        apiKey,
        signal,
        ARK_CATALOG_TIMEOUT_MS,
        async (fetchSignal) => {
          const data = await this.client(apiKey).get<unknown>('/models', {
            signal: fetchSignal,
          });
          const parsed = arkCatalogSchema.safeParse(data);
          if (!parsed.success) {
            throw providerErrorFromCode('INVALID_RESPONSE', {
              invalidResponseStage: 'response_transport',
            });
          }

          const discovered = new Map<string, ProviderModel>();
          const metadataById = new Map<string, ArkModelMetadata>();
          for (const entry of parsed.data.data) {
            if (!isChatCapableArkModel(entry)) continue;
            const id = normalizeArkModelId(entry.id);
            if (discovered.has(id)) continue;
            const profile = reasoningProfileForArkModel(entry);
            const contextWindow = arkContextWindow(entry);
            discovered.set(id, {
              id,
              name: entry.name?.trim() || id,
              defaultReasoningEffort: profile.defaultEffort,
              reasoningEfforts: profile.efforts,
              contextWindow,
            });
            metadataById.set(id, {
              id,
              contextWindow,
              defaultReasoningEffort: profile.defaultEffort,
              reasoningEfforts: profile.efforts,
              supportsReasoning: profile.supportsReasoning,
              supportsWebSearch: supportsArkWebSearch(entry),
            });
          }

          const models = [...discovered.values()].sort((left, right) =>
            compareArkModels(left.id, right.id),
          );
          if (!fetchSignal.aborted) {
            this.catalog = { apiKey, at: Date.now(), models, metadataById };
          }
          return models;
        },
      );
    } catch (error) {
      return normalizeError(error, signal);
    }
  }

  async compact(
    selection: ModelSelection,
    request: ModelRequest,
  ): Promise<Awaited<ReturnType<Provider['compact']>>> {
    try {
      const model = await this.getModel(selection);
      const modelId = normalizeArkModelId(selection.model);
      const contextWindow =
        this.catalog?.metadataById.get(modelId)?.contextWindow ?? ARK_DEFAULT_CONTEXT_WINDOW;
      return await runSummaryCompaction(model, request, contextWindow, reportedUsage);
    } catch (error) {
      return normalizeError(error, request.signal);
    }
  }
}
