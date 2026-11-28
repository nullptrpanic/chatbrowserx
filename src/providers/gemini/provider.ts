import {
  Usage,
  type AgentInputItem,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type ModelRetryAdvice,
  type ModelRetryAdviceRequest,
  type ResponseStreamEvent,
} from '@openai/agents-core';
import { z } from 'zod';
import type { ModelSelection, Provider, ProviderModel } from '../provider';
import type { ModelUsage } from '../model-events';
import { isProviderError, providerErrorFromCode } from '../provider-error';
import { isAbortFailure, retryAfterMs } from '../../shared/net/http-failure';
import {
  compareGeminiModels,
  GEMINI_API_BASE_URL,
  GEMINI_CATALOG_TIMEOUT_MS,
  GEMINI_CATALOG_TTL_MS,
  GEMINI_DEFAULT_CONTEXT_WINDOW,
  GEMINI_REQUEST_TIMEOUT_MS,
  isChatCapableGeminiModel,
  normalizeGeminiModelId,
  reasoningProfileForModel,
} from './gemini-constants';
import {
  buildGeminiGenerateContentRequest,
  parseGeminiSseStream,
  streamGeminiEvents,
} from './wire';

export type FetchPort = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const MAX_RETRY_AFTER_MS = 60_000;
const MAX_CATALOG_PAGES = 5;

const COMPACTION_PROMPT =
  'Summarize the conversation above into a concise, factual continuation brief for resuming the task. ' +
  'Preserve the user goal, constraints, completed actions, key findings (URLs, IDs, data), and pending next steps. ' +
  'Output only the summary text without calling any tools.';

const geminiCatalogPageSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        displayName: z.string().optional(),
        inputTokenLimit: z.number().int().positive().optional(),
        supportedGenerationMethods: z.array(z.string()).optional(),
        thinking: z.boolean().optional(),
      }),
    )
    .default([]),
  nextPageToken: z.string().optional(),
});

interface ParsedUpstreamError {
  readonly status?: string;
  readonly message?: string;
  readonly reasons: readonly string[];
}

function parseUpstreamErrorBody(text: string): ParsedUpstreamError {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || !('error' in parsed)) {
      return { reasons: [] };
    }
    const err = parsed.error;
    if (typeof err !== 'object' || err === null) return { reasons: [] };
    const status = 'status' in err && typeof err.status === 'string' ? err.status : undefined;
    const message = 'message' in err && typeof err.message === 'string' ? err.message : undefined;
    const reasons: string[] = [];
    if ('details' in err && Array.isArray(err.details)) {
      for (const detail of err.details) {
        if (
          typeof detail === 'object' &&
          detail !== null &&
          'reason' in detail &&
          typeof detail.reason === 'string'
        ) {
          reasons.push(detail.reason);
        }
      }
    }
    return {
      ...(status ? { status } : {}),
      ...(message ? { message } : {}),
      reasons,
    };
  } catch {
    return { reasons: [] };
  }
}

function isInvalidApiKeyError(detail: ParsedUpstreamError): boolean {
  if (
    detail.reasons.some((reason) => reason === 'API_KEY_INVALID' || reason === 'API_KEY_EXPIRED')
  ) {
    return true;
  }
  const message = detail.message?.toLowerCase() ?? '';
  return message.includes('api key not valid') || message.includes('api_key_invalid');
}

function isContextLimitError(detail: ParsedUpstreamError): boolean {
  const message = detail.message?.toLowerCase() ?? '';
  return (
    message.includes('exceeds the maximum number of tokens') ||
    message.includes('token count exceeds') ||
    message.includes('input token count') ||
    message.includes('context length') ||
    message.includes('maximum context')
  );
}

function isTimeoutFailure(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'TimeoutError'
    : typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        error.name === 'TimeoutError';
}

function normalizeHttpError(status: number, headers: Headers, bodyText: string): never {
  const rawRetryAfter = retryAfterMs(headers.get('retry-after'));
  const options = {
    status,
    retryAfterMs: rawRetryAfter === null ? null : Math.min(rawRetryAfter, MAX_RETRY_AFTER_MS),
  };
  const detail = parseUpstreamErrorBody(bodyText);

  if (status === 401 || isInvalidApiKeyError(detail)) {
    throw providerErrorFromCode('AUTH', options);
  }
  if (status === 403) {
    throw providerErrorFromCode('FORBIDDEN', options);
  }
  if (status === 429) {
    throw providerErrorFromCode('RATE_LIMIT', options);
  }
  if (status === 400 && isContextLimitError(detail)) {
    throw providerErrorFromCode('CONTEXT_LIMIT', options);
  }
  if (status === 408 || status >= 500) {
    throw providerErrorFromCode('TRANSIENT', options);
  }
  throw providerErrorFromCode('INVALID_RESPONSE', {
    ...options,
    invalidResponseStage: 'request_contract',
  });
}

function normalizeError(error: unknown, signal?: AbortSignal): never {
  if (isProviderError(error)) throw error;
  if (signal?.aborted) throw providerErrorFromCode('ABORTED');
  if (isAbortFailure(error)) throw providerErrorFromCode('ABORTED');
  if (isTimeoutFailure(error)) {
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'request_transport',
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

function extractReportedUsage(raw: Record<string, unknown> | undefined): ModelUsage | null {
  if (!raw) return null;
  const inputTokens = raw.inputTokens;
  const outputTokens = raw.outputTokens;
  const totalTokens = raw.totalTokens;
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    typeof totalTokens !== 'number'
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(typeof raw.cachedInputTokens === 'number'
      ? { cachedInputTokens: raw.cachedInputTokens }
      : {}),
    ...(typeof raw.reasoningOutputTokens === 'number'
      ? { reasoningOutputTokens: raw.reasoningOutputTokens }
      : {}),
  };
}

class GeminiLanguageModel implements Model {
  constructor(
    private readonly getApiKey: (signal?: AbortSignal) => Promise<string | undefined>,
    private readonly onAuthFailure: (apiKey: string) => void,
    private readonly selection: ModelSelection,
    private readonly fetchPort: FetchPort,
    private readonly baseUrl: string,
  ) {}

  async *getStreamedResponse(request: ModelRequest): AsyncGenerator<ResponseStreamEvent> {
    try {
      request.signal?.throwIfAborted();
      const apiKey = (await this.getApiKey(request.signal))?.trim();
      if (!apiKey) throw providerErrorFromCode('AUTH');

      const modelId = normalizeGeminiModelId(this.selection.model);
      const { body, codec } = buildGeminiGenerateContentRequest(request, this.selection);
      const timeoutSignal = AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS);
      const fetchSignal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal;

      const response = await this.fetchPort(
        `${this.baseUrl}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(body),
          signal: fetchSignal,
        },
      );

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        try {
          normalizeHttpError(response.status, response.headers, text);
        } catch (error) {
          if (isProviderError(error) && error.code === 'AUTH') {
            this.onAuthFailure(apiKey);
          }
          throw error;
        }
      }

      if (!response.body) {
        throw providerErrorFromCode('INVALID_RESPONSE', {
          invalidResponseStage: 'response_transport',
        });
      }

      const chunks = parseGeminiSseStream(response.body, {
        signal: request.signal,
        idleTimeoutMs: GEMINI_REQUEST_TIMEOUT_MS,
      });
      for await (const event of streamGeminiEvents(chunks, codec, {
        explicitMaxTokens: request.modelSettings.maxTokens !== undefined,
      })) {
        yield event;
      }
    } catch (error) {
      normalizeError(error, request.signal);
    }
  }

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    for await (const event of this.getStreamedResponse(request)) {
      if (event.type === 'response_done') {
        const { response } = event;
        return {
          usage: new Usage({
            requests: response.usage.requests ?? 1,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            totalTokens: response.usage.totalTokens,
          }),
          output: response.output,
          responseId: response.id,
          ...(response.rawUsage ? { rawUsage: response.rawUsage } : {}),
        };
      }
    }
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'stream_interrupted',
    });
  }

  getRetryAdvice(args: ModelRetryAdviceRequest): ModelRetryAdvice | undefined {
    if (!isProviderError(args.error)) return undefined;
    return {
      suggested: args.error.retryable,
      ...(args.error.retryAfterMs === null ? {} : { retryAfterMs: args.error.retryAfterMs }),
      ...(args.error.status === null ? {} : { replaySafety: 'safe' as const }),
      normalized: {
        isAbort: args.error.code === 'ABORTED',
        isNetworkError: args.error.code === 'TRANSIENT',
        ...(args.error.status === null ? {} : { statusCode: args.error.status }),
      },
    };
  }
}

export class GeminiProvider implements Provider {
  readonly credentialSync = undefined;
  private catalog: {
    apiKey: string;
    at: number;
    models: readonly ProviderModel[];
  } | null = null;
  private pendingCatalog: {
    apiKey: string;
    promise: Promise<readonly ProviderModel[]>;
    waiters: number;
    abort: () => void;
  } | null = null;

  constructor(
    private readonly credentials: {
      getApiKey(signal?: AbortSignal): Promise<string | undefined>;
    },
    private readonly fetchPort: FetchPort = (input, init) => globalThis.fetch(input, init),
    private readonly baseUrl: string = GEMINI_API_BASE_URL,
  ) {}

  async getModel(selection: ModelSelection): Promise<Model> {
    return new GeminiLanguageModel(
      (signal) => this.credentials.getApiKey(signal),
      (staleKey) => {
        if (this.catalog?.apiKey === staleKey) this.catalog = null;
      },
      selection,
      this.fetchPort,
      this.baseUrl,
    );
  }

  async listModels(signal: AbortSignal): Promise<readonly ProviderModel[]> {
    try {
      signal.throwIfAborted();
      const apiKey = (await this.credentials.getApiKey(signal))?.trim();
      if (!apiKey) throw providerErrorFromCode('AUTH');
      if (this.catalog?.apiKey === apiKey && Date.now() - this.catalog.at < GEMINI_CATALOG_TTL_MS) {
        return this.catalog.models;
      }

      let entry = this.pendingCatalog?.apiKey === apiKey ? this.pendingCatalog : null;
      if (entry === null) {
        const controller = new AbortController();
        const fetchSignal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(GEMINI_CATALOG_TIMEOUT_MS),
        ]);
        const load = this.fetchCatalog(apiKey, fetchSignal).then((models) => {
          this.catalog = { apiKey, at: Date.now(), models };
          return models;
        });
        const created = {
          apiKey,
          promise: load,
          waiters: 0,
          abort: () => controller.abort(),
        };
        this.pendingCatalog = created;
        const cleanup = () => {
          if (this.pendingCatalog === created) this.pendingCatalog = null;
        };
        void load.then(cleanup, cleanup);
        entry = created;
      }

      entry.waiters += 1;
      const activeEntry = entry;
      return await new Promise<readonly ProviderModel[]>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
          if (activeEntry.waiters === 0) activeEntry.abort();
          reject(providerErrorFromCode('ABORTED'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        activeEntry.promise.then(
          (models) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
            resolve(models);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
            reject(error);
          },
        );
      });
    } catch (error) {
      return normalizeError(error, signal);
    }
  }

  private async fetchCatalog(
    apiKey: string,
    signal: AbortSignal,
  ): Promise<readonly ProviderModel[]> {
    const discovered = new Map<string, ProviderModel>();
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
      const url = new URL(`${this.baseUrl}/models`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      const response = await this.fetchPort(url.toString(), {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        try {
          normalizeHttpError(response.status, response.headers, text);
        } catch (error) {
          if (isProviderError(error) && error.code === 'AUTH' && this.catalog?.apiKey === apiKey) {
            this.catalog = null;
          }
          throw error;
        }
      }

      const rawJson: unknown = await response.json().catch(() => {
        throw providerErrorFromCode('INVALID_RESPONSE', {
          invalidResponseStage: 'response_transport',
        });
      });
      const parsed = geminiCatalogPageSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw providerErrorFromCode('INVALID_RESPONSE', {
          invalidResponseStage: 'response_transport',
        });
      }

      for (const model of parsed.data.models) {
        if (!model.supportedGenerationMethods?.includes('generateContent')) continue;
        const id = normalizeGeminiModelId(model.name);
        if (!isChatCapableGeminiModel(id)) continue;
        const profile = reasoningProfileForModel(id, model.thinking);
        discovered.set(id, {
          id,
          name: model.displayName ?? id,
          defaultReasoningEffort: profile.defaultEffort,
          reasoningEfforts: profile.efforts,
          contextWindow: model.inputTokenLimit ?? GEMINI_DEFAULT_CONTEXT_WINDOW,
        });
      }

      if (!parsed.data.nextPageToken) break;
      pageToken = parsed.data.nextPageToken;
    }

    return [...discovered.values()].sort((left, right) => compareGeminiModels(left.id, right.id));
  }

  async compact(
    selection: ModelSelection,
    request: ModelRequest,
  ): Promise<Awaited<ReturnType<Provider['compact']>>> {
    try {
      const model = await this.getModel(selection);
      const baseInput: AgentInputItem[] =
        typeof request.input === 'string'
          ? [
              {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: request.input }],
              },
            ]
          : [...request.input];
      const compactionInput: AgentInputItem[] = [
        ...baseInput,
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: COMPACTION_PROMPT }],
        },
      ];
      const response = await model.getResponse({
        ...request,
        input: compactionInput,
        tools: [],
        handoffs: [],
        outputType: 'text',
        modelSettings: {
          ...request.modelSettings,
          toolChoice: 'none',
        },
      });
      const usage = extractReportedUsage(response.rawUsage);
      const summary = response.output
        .flatMap((item) =>
          item.type === 'message' && item.role === 'assistant'
            ? item.content.flatMap((part) => (part.type === 'output_text' ? [part.text] : []))
            : [],
        )
        .join('\n\n')
        .trim();
      if (!summary) {
        throw providerErrorFromCode('INVALID_RESPONSE', {
          invalidResponseStage: 'compaction_schema',
          usage,
        });
      }
      return {
        items: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `[Context Summary]\n\n${summary}` }],
          },
        ],
        usage,
      };
    } catch (error) {
      return normalizeError(error, request.signal);
    }
  }
}
