import type { AgentInputItem, ModelRequest, ResponseStreamEvent } from '@openai/agents-core';
import type { ModelSelection } from '../provider';
import type { ModelActivity, ModelUsage } from '../model-events';
import { providerErrorFromCode } from '../provider-error';
import { bytesToBase64 } from '../../shared/base64';
import { isAbortFailure } from '../../shared/net/http-failure';
import {
  buildThinkingConfig,
  GEMINI_REQUEST_TIMEOUT_MS,
  requiresThoughtSignatureForFunctionCalls,
  supportsGeminiToolCombination,
} from './gemini-constants';
import { GeminiToolCodec } from './tool-namespace';

const THOUGHT_SIGNATURE_KEY = 'geminiThoughtSignature';
const SERVER_TOOL_PARTS_KEY = 'geminiServerToolParts';
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

export interface GeminiInlineData {
  readonly mimeType: string;
  readonly data: string;
}

export interface GeminiFileData {
  readonly mimeType?: string;
  readonly fileUri: string;
}

export interface GeminiFunctionCall {
  readonly id?: string;
  readonly name: string;
  readonly args?: Record<string, unknown>;
}

export interface GeminiFunctionResponsePart {
  readonly inlineData?: GeminiInlineData;
  readonly fileData?: GeminiFileData;
}

export interface GeminiFunctionResponse {
  readonly id?: string;
  readonly name: string;
  readonly response: Record<string, unknown>;
  readonly parts?: readonly GeminiFunctionResponsePart[];
}

export interface GeminiServerToolCall {
  readonly id?: string;
  readonly toolType?: string;
  readonly args?: Record<string, unknown>;
}

export interface GeminiServerToolResponse {
  readonly id?: string;
  readonly toolType?: string;
  readonly response?: Record<string, unknown>;
}

export interface GeminiPart {
  readonly text?: string;
  readonly thought?: boolean;
  readonly thoughtSignature?: string;
  readonly inlineData?: GeminiInlineData;
  readonly fileData?: GeminiFileData;
  readonly functionCall?: GeminiFunctionCall;
  readonly functionResponse?: GeminiFunctionResponse;
  readonly toolCall?: GeminiServerToolCall;
  readonly toolResponse?: GeminiServerToolResponse;
}

export interface GeminiContent {
  readonly role: 'user' | 'model';
  readonly parts: GeminiPart[];
}

export interface GeminiFunctionDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
}

export interface GeminiToolDefinition {
  readonly functionDeclarations?: readonly GeminiFunctionDeclaration[];
  readonly googleSearch?: Record<string, never>;
}

export interface GeminiToolConfig {
  readonly includeServerSideToolInvocations?: boolean;
  readonly functionCallingConfig?: {
    readonly mode: 'AUTO' | 'ANY' | 'NONE' | 'VALIDATED';
    readonly allowedFunctionNames?: readonly string[];
  };
}

export interface GeminiGenerateContentRequest {
  readonly systemInstruction?: { readonly parts: readonly { readonly text: string }[] };
  readonly contents: readonly GeminiContent[];
  readonly tools?: readonly GeminiToolDefinition[];
  readonly toolConfig?: GeminiToolConfig;
  readonly generationConfig?: Record<string, unknown>;
}

export interface GeminiGroundingChunk {
  readonly web?: {
    readonly uri?: string;
    readonly title?: string;
  };
}

export interface GeminiGroundingMetadata {
  readonly webSearchQueries?: readonly string[];
  readonly groundingChunks?: readonly GeminiGroundingChunk[];
}

export interface GeminiUsageMetadata {
  readonly promptTokenCount?: number;
  readonly candidatesTokenCount?: number;
  readonly thoughtsTokenCount?: number;
  readonly cachedContentTokenCount?: number;
  readonly totalTokenCount?: number;
}

export interface GeminiCandidate {
  readonly content?: {
    readonly role?: string;
    readonly parts?: readonly GeminiPart[];
  };
  readonly finishReason?: string;
  readonly groundingMetadata?: GeminiGroundingMetadata;
}

export interface GeminiResponseChunk {
  readonly responseId?: string;
  readonly candidates?: readonly GeminiCandidate[];
  readonly promptFeedback?: {
    readonly blockReason?: string;
  };
  readonly usageMetadata?: GeminiUsageMetadata;
}

export interface BuiltGeminiRequest {
  readonly body: GeminiGenerateContentRequest;
  readonly codec: GeminiToolCodec;
}

export function parseDataUrl(value: string): GeminiInlineData | null {
  if (!value.startsWith('data:')) return null;
  const comma = value.indexOf(',');
  if (comma <= 5) return null;
  const header = value.slice(5, comma);
  const data = value.slice(comma + 1);
  if (!data) return null;
  const parts = header.split(';');
  const isBase64 = parts.some((segment) => segment.trim().toLowerCase() === 'base64');
  if (!isBase64) return null;
  const mimeType = parts[0]?.trim() || 'application/octet-stream';
  return { mimeType, data };
}

function readThoughtSignature(
  providerData: Record<string, unknown> | undefined,
): string | undefined {
  const signature = providerData?.[THOUGHT_SIGNATURE_KEY];
  return typeof signature === 'string' && signature.length > 0 ? signature : undefined;
}

function readServerToolParts(providerData: Record<string, unknown> | undefined): GeminiPart[] {
  const raw = providerData?.[SERVER_TOOL_PARTS_KEY];
  if (!Array.isArray(raw)) return [];
  const parts: GeminiPart[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue;
    const part = candidate as Record<string, unknown>;
    const thoughtSignature =
      typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
        ? part.thoughtSignature
        : undefined;
    if (
      typeof part.toolCall === 'object' &&
      part.toolCall !== null &&
      !Array.isArray(part.toolCall)
    ) {
      parts.push({
        toolCall: structuredClone(part.toolCall) as GeminiServerToolCall,
        ...(thoughtSignature ? { thoughtSignature } : {}),
      });
    } else if (
      typeof part.toolResponse === 'object' &&
      part.toolResponse !== null &&
      !Array.isArray(part.toolResponse)
    ) {
      parts.push({
        toolResponse: structuredClone(part.toolResponse) as GeminiServerToolResponse,
        ...(thoughtSignature ? { thoughtSignature } : {}),
      });
    }
  }
  return parts;
}

function normalizeJsonSchema(schema: unknown): Record<string, unknown> {
  if (typeof schema === 'object' && schema !== null && !Array.isArray(schema)) {
    return structuredClone(schema) as Record<string, unknown>;
  }
  return { type: 'object', properties: {} };
}

function parseJsonObjectArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return parsed === undefined ? {} : { value: parsed };
  } catch {
    return raw.trim().length > 0 ? { raw } : {};
  }
}

function toGeminiImagePart(image: unknown): GeminiPart | null {
  if (typeof image === 'string') {
    const inlineData = parseDataUrl(image);
    if (inlineData) return { inlineData };
    if (/^https?:\/\//i.test(image)) return { fileData: { fileUri: image } };
    return null;
  }
  if (typeof image === 'object' && image !== null) {
    if ('data' in image) {
      const mediaType =
        'mediaType' in image && typeof image.mediaType === 'string' && image.mediaType.trim()
          ? image.mediaType.trim()
          : 'image/png';
      if (typeof image.data === 'string') {
        const inlineData = parseDataUrl(image.data);
        return inlineData
          ? { inlineData }
          : { inlineData: { mimeType: mediaType, data: image.data } };
      }
      if (image.data instanceof Uint8Array) {
        return { inlineData: { mimeType: mediaType, data: bytesToBase64(image.data) } };
      }
    }
    if ('url' in image && typeof image.url === 'string') {
      return toGeminiImagePart(image.url);
    }
  }
  return null;
}

function toGeminiFilePart(file: unknown): GeminiPart | null {
  if (typeof file === 'string') {
    const inlineData = parseDataUrl(file);
    return inlineData ? { inlineData } : null;
  }
  if (typeof file === 'object' && file !== null) {
    if ('data' in file && 'mediaType' in file && typeof file.mediaType === 'string') {
      if (typeof file.data === 'string') {
        const inlineData = parseDataUrl(file.data);
        return inlineData
          ? { inlineData }
          : { inlineData: { mimeType: file.mediaType, data: file.data } };
      }
      if (file.data instanceof Uint8Array) {
        return { inlineData: { mimeType: file.mediaType, data: bytesToBase64(file.data) } };
      }
    }
    if ('url' in file && typeof file.url === 'string') {
      const inlineData = parseDataUrl(file.url);
      if (inlineData) return { inlineData };
      if (/^https?:\/\//i.test(file.url)) return { fileData: { fileUri: file.url } };
    }
  }
  return null;
}

function isFunctionResponseOnly(parts: readonly GeminiPart[]): boolean {
  return parts.length > 0 && parts.every((part) => part.functionResponse !== undefined);
}

function appendContentParts(
  contents: GeminiContent[],
  role: 'user' | 'model',
  parts: GeminiPart[],
): void {
  if (parts.length === 0) return;
  const previous = contents.at(-1);
  if (
    previous &&
    previous.role === role &&
    (role !== 'user' || isFunctionResponseOnly(previous.parts) === isFunctionResponseOnly(parts))
  ) {
    previous.parts.push(...parts);
  } else {
    contents.push({ role, parts: [...parts] });
  }
}

function convertFunctionResultOutput(
  output: Extract<AgentInputItem, { type: 'function_call_result' }>['output'],
): { response: Record<string, unknown>; parts?: GeminiFunctionResponsePart[] } {
  if (typeof output === 'string') {
    return { response: { output } };
  }
  if (!Array.isArray(output)) {
    if (output.type === 'text') return { response: { output: output.text } };
    if (output.type === 'image') {
      const media = toGeminiImagePart(output.image);
      if (media?.inlineData) {
        return {
          response: { output: 'Image attached.' },
          parts: [{ inlineData: media.inlineData }],
        };
      }
      if (media?.fileData) {
        return {
          response: { output: 'Image attached.' },
          parts: [{ fileData: media.fileData }],
        };
      }
      return { response: { output: 'Image unavailable.' } };
    }
    if (output.type === 'file') {
      const media = toGeminiFilePart(output.file);
      if (media?.inlineData) {
        return {
          response: { output: 'File attached.' },
          parts: [{ inlineData: media.inlineData }],
        };
      }
      if (media?.fileData) {
        return {
          response: { output: 'File attached.' },
          parts: [{ fileData: media.fileData }],
        };
      }
      return { response: { output: 'File unavailable.' } };
    }
    return { response: { output: '' } };
  }

  const texts: string[] = [];
  const mediaParts: GeminiFunctionResponsePart[] = [];
  for (const part of output) {
    if (part.type === 'input_text') {
      texts.push(part.text);
    } else if (part.type === 'input_image') {
      const media = toGeminiImagePart(part.image);
      if (media?.inlineData) mediaParts.push({ inlineData: media.inlineData });
      else if (media?.fileData) mediaParts.push({ fileData: media.fileData });
    } else if (part.type === 'input_file') {
      const media = toGeminiFilePart(part.file);
      if (media?.inlineData) mediaParts.push({ inlineData: media.inlineData });
      else if (media?.fileData) mediaParts.push({ fileData: media.fileData });
    }
  }
  return {
    response: { output: texts.join('\n') || (mediaParts.length > 0 ? 'Attachment provided.' : '') },
    ...(mediaParts.length > 0 ? { parts: mediaParts } : {}),
  };
}

function buildFunctionDeclarations(
  request: ModelRequest,
  codec: GeminiToolCodec,
): GeminiFunctionDeclaration[] {
  const declarations: GeminiFunctionDeclaration[] = [];
  for (const tool of request.tools) {
    if (tool.type !== 'function') continue;
    declarations.push({
      name: codec.encode(tool.name, tool.namespace),
      description: tool.description,
      parametersJsonSchema: normalizeJsonSchema(tool.parameters),
    });
  }
  for (const handoff of request.handoffs) {
    declarations.push({
      name: codec.encode(handoff.toolName, undefined),
      description: handoff.toolDescription,
      parametersJsonSchema: normalizeJsonSchema(handoff.inputJsonSchema),
    });
  }
  return declarations;
}

function findActiveTurnStartIndex(items: readonly AgentInputItem[]): number {
  let seenCompletedAssistantMessage = false;
  let activeStart = 0;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item) continue;
    if (item.type === 'function_call') {
      seenCompletedAssistantMessage = false;
      continue;
    }
    if (item.type === 'message' || (!item.type && 'role' in item)) {
      if (item.role === 'assistant') {
        seenCompletedAssistantMessage = true;
      } else if (item.role === 'user' && seenCompletedAssistantMessage) {
        activeStart = index;
        seenCompletedAssistantMessage = false;
      }
    }
  }
  return activeStart;
}

function collectSentinelSignedCallIndices(
  items: readonly AgentInputItem[],
  modelId: string,
): Set<number> {
  const sentinelIndices = new Set<number>();
  if (!requiresThoughtSignatureForFunctionCalls(modelId)) return sentinelIndices;

  const activeTurnStart = findActiveTurnStartIndex(items);
  let groupFirstIndex: number | null = null;
  let groupHasSignature = false;

  const flushGroup = (): void => {
    if (groupFirstIndex !== null && !groupHasSignature && groupFirstIndex >= activeTurnStart) {
      sentinelIndices.add(groupFirstIndex);
    }
    groupFirstIndex = null;
    groupHasSignature = false;
  };

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item) continue;
    if (item.type === 'function_call') {
      if (groupFirstIndex === null) groupFirstIndex = index;
      if (readThoughtSignature(item.providerData) !== undefined) groupHasSignature = true;
    } else {
      flushGroup();
    }
  }
  flushGroup();

  return sentinelIndices;
}

/** Converts a framework ModelRequest into a Gemini v1beta generateContent payload. */
export function buildGeminiGenerateContentRequest(
  request: ModelRequest,
  selection: ModelSelection,
): BuiltGeminiRequest {
  const codec = new GeminiToolCodec(request.tools, request.handoffs);
  const systemParts: { readonly text: string }[] = [];
  if (request.systemInstructions?.trim()) {
    systemParts.push({ text: request.systemInstructions });
  }

  const contents: GeminiContent[] = [];
  const callWireNames = new Map<string, string>();
  const sentinelCallIndices = Array.isArray(request.input)
    ? collectSentinelSignedCallIndices(request.input, selection.model)
    : new Set<number>();

  if (typeof request.input === 'string') {
    appendContentParts(contents, 'user', [{ text: request.input }]);
  } else {
    for (let index = 0; index < request.input.length; index += 1) {
      const item = request.input[index];
      if (!item) continue;
      if (item.type === 'message' || (!item.type && 'role' in item)) {
        if (item.role === 'system') {
          if (item.content.trim()) systemParts.push({ text: item.content });
          continue;
        }
        if (item.role === 'user') {
          const parts: GeminiPart[] = [];
          if (typeof item.content === 'string') {
            if (item.content.length > 0) parts.push({ text: item.content });
          } else {
            for (const part of item.content) {
              if (part.type === 'input_text') {
                parts.push({ text: part.text });
              } else if (part.type === 'input_image') {
                const media = toGeminiImagePart(part.image);
                if (media) parts.push(media);
              } else if (part.type === 'input_file') {
                const media = toGeminiFilePart(part.file);
                if (media) parts.push(media);
              }
            }
          }
          appendContentParts(contents, 'user', parts);
          continue;
        }
        if (item.role === 'assistant') {
          const parts: GeminiPart[] = [];
          const itemSignature = readThoughtSignature(item.providerData);
          for (const part of item.content) {
            const partSignature = readThoughtSignature(part.providerData);
            if (part.type === 'output_text') {
              parts.push({
                text: part.text,
                ...(partSignature ? { thoughtSignature: partSignature } : {}),
              });
            } else if (part.type === 'refusal') {
              parts.push({
                text: part.refusal,
                ...(partSignature ? { thoughtSignature: partSignature } : {}),
              });
            }
          }
          if (itemSignature && parts.length > 0) {
            const last = parts.at(-1);
            if (last && !last.thoughtSignature) {
              parts[parts.length - 1] = { ...last, thoughtSignature: itemSignature };
            }
          }
          appendContentParts(contents, 'model', parts);
          continue;
        }
      }

      if (item.type === 'hosted_tool_call') {
        const serverParts = readServerToolParts(item.providerData);
        if (serverParts.length > 0) {
          appendContentParts(contents, 'model', serverParts);
        }
        continue;
      }

      if (item.type === 'function_call') {
        const wireName = codec.encode(item.name, item.namespace);
        callWireNames.set(item.callId, wireName);
        const signature =
          readThoughtSignature(item.providerData) ??
          (sentinelCallIndices.has(index) ? SKIP_THOUGHT_SIGNATURE_VALIDATOR : undefined);
        appendContentParts(contents, 'model', [
          {
            functionCall: {
              id: item.callId,
              name: wireName,
              args: parseJsonObjectArguments(item.arguments),
            },
            ...(signature ? { thoughtSignature: signature } : {}),
          },
        ]);
        continue;
      }

      if (item.type === 'function_call_result') {
        const wireName = callWireNames.get(item.callId) ?? codec.encode(item.name, item.namespace);
        const converted = convertFunctionResultOutput(item.output);
        appendContentParts(contents, 'user', [
          {
            functionResponse: {
              id: item.callId,
              name: wireName,
              response: converted.response,
              ...(converted.parts ? { parts: converted.parts } : {}),
            },
          },
        ]);
      }
    }
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Continue.' }] });
  }

  const declarations = buildFunctionDeclarations(request, codec);
  const toolChoice = request.modelSettings.toolChoice;
  let tools: GeminiToolDefinition[] | undefined;
  let toolConfig: GeminiToolConfig | undefined;

  if (toolChoice !== 'none') {
    if (toolChoice === undefined || toolChoice === 'auto') {
      if (declarations.length > 0) {
        if (supportsGeminiToolCombination(selection.model)) {
          tools = [{ functionDeclarations: declarations }, { googleSearch: {} }];
          toolConfig = {
            includeServerSideToolInvocations: true,
            functionCallingConfig: { mode: 'VALIDATED' },
          };
        } else {
          tools = [{ functionDeclarations: declarations }];
          toolConfig = {
            functionCallingConfig: { mode: 'AUTO' },
          };
        }
      } else {
        tools = [{ googleSearch: {} }];
      }
    } else if (toolChoice === 'required') {
      if (declarations.length > 0) {
        tools = [{ functionDeclarations: declarations }];
        toolConfig = {
          functionCallingConfig: { mode: 'ANY' },
        };
      }
    } else if (declarations.length > 0) {
      const allowed = codec.resolveToolChoiceName(toolChoice);
      tools = [{ functionDeclarations: declarations }];
      toolConfig = {
        functionCallingConfig: allowed
          ? { mode: 'ANY', allowedFunctionNames: [allowed] }
          : { mode: 'ANY' },
      };
    }
  }

  const generationConfig: Record<string, unknown> = {};
  const thinkingConfig = buildThinkingConfig(selection.model, selection.reasoningEffort);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  if (request.modelSettings.temperature !== undefined) {
    generationConfig.temperature = request.modelSettings.temperature;
  }
  if (request.modelSettings.topP !== undefined) {
    generationConfig.topP = request.modelSettings.topP;
  }
  if (request.modelSettings.maxTokens !== undefined) {
    generationConfig.maxOutputTokens = request.modelSettings.maxTokens;
  }
  if (typeof request.outputType === 'object' && request.outputType.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = normalizeJsonSchema(request.outputType.schema);
  }

  return {
    codec,
    body: {
      ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
      contents,
      ...(tools ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    },
  };
}

export function extractGeminiUsage(raw: GeminiUsageMetadata | undefined): ModelUsage | null {
  if (!raw) return null;
  const inputTokens = raw.promptTokenCount;
  if (typeof inputTokens !== 'number') return null;
  const candidateTokens =
    typeof raw.candidatesTokenCount === 'number' ? raw.candidatesTokenCount : 0;
  const thoughtTokens =
    typeof raw.thoughtsTokenCount === 'number' ? raw.thoughtsTokenCount : undefined;
  const outputTokens = candidateTokens + (thoughtTokens ?? 0);
  const totalTokens =
    typeof raw.totalTokenCount === 'number' ? raw.totalTokenCount : inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(typeof raw.cachedContentTokenCount === 'number'
      ? { cachedInputTokens: raw.cachedContentTokenCount }
      : {}),
    ...(thoughtTokens === undefined ? {} : { reasoningOutputTokens: thoughtTokens }),
  };
}

function parseSseBlock(block: string): GeminiResponseChunk | null {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Unexpected chunk shape');
    }
    return parsed as GeminiResponseChunk;
  } catch {
    throw providerErrorFromCode('INVALID_RESPONSE', { invalidResponseStage: 'sse_decode' });
  }
}

/** Reads Server-Sent Events from a Gemini stream with an idle timeout and abort propagation. */
export async function* parseGeminiSseStream(
  body: ReadableStream<Uint8Array>,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly idleTimeoutMs?: number | undefined;
  } = {},
): AsyncGenerator<GeminiResponseChunk> {
  const { signal, idleTimeoutMs = GEMINI_REQUEST_TIMEOUT_MS } = options;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => {
    cancelReader();
  };
  if (signal) {
    if (signal.aborted) {
      cancelReader();
      throw providerErrorFromCode('ABORTED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      cancelReader();
    }, idleTimeoutMs);
  };

  try {
    resetTimer();
    while (true) {
      const { value, done } = await reader.read();
      if (timedOut) {
        throw providerErrorFromCode('TRANSIENT', { transientStage: 'stream_idle_timeout' });
      }
      if (signal?.aborted) {
        throw providerErrorFromCode('ABORTED');
      }
      if (done) break;
      resetTimer();
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const chunk = parseSseBlock(frame);
        if (chunk) yield chunk;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const frame of buffer.split(/\r?\n\r?\n/)) {
        const chunk = parseSseBlock(frame);
        if (chunk) yield chunk;
      }
    }
  } catch (error) {
    if (timedOut) {
      throw providerErrorFromCode('TRANSIENT', { transientStage: 'stream_idle_timeout' });
    }
    if (signal?.aborted || isAbortFailure(error)) {
      throw providerErrorFromCode('ABORTED');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

interface PendingSearchCall {
  readonly id: string;
  readonly queries: string[];
  readonly rawParts: GeminiPart[];
  emitted: boolean;
}

type StreamOutputItem = Extract<
  ResponseStreamEvent,
  { type: 'response_done' }
>['response']['output'][number];

function createHostedWebSearchItem(
  id: string,
  queries: readonly string[],
  sources: readonly { readonly url: string; readonly title?: string }[],
  rawParts: readonly GeminiPart[] = [],
): Extract<StreamOutputItem, { type: 'hosted_tool_call' }> {
  return {
    type: 'hosted_tool_call',
    id,
    name: 'web_search_call',
    status: 'completed',
    providerData: {
      type: 'web_search_call',
      id,
      action: {
        type: 'search',
        queries: [...queries],
        ...(sources.length > 0 ? { sources } : {}),
      },
      ...(rawParts.length > 0 ? { [SERVER_TOOL_PARTS_KEY]: structuredClone(rawParts) } : {}),
    },
  };
}

function extractGroundingSources(
  metadata: GeminiGroundingMetadata | undefined,
): { readonly url: string; readonly title?: string }[] {
  if (!metadata?.groundingChunks?.length) return [];
  const sources: { readonly url: string; readonly title?: string }[] = [];
  for (const chunk of metadata.groundingChunks) {
    const uri = chunk.web?.uri;
    if (!uri) continue;
    sources.push({
      url: uri,
      ...(chunk.web?.title ? { title: chunk.web.title } : {}),
    });
  }
  return sources;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/** Transforms Gemini response chunks into canonical @openai/agents-core StreamEvents. */
export async function* streamGeminiEvents(
  chunks: AsyncIterable<GeminiResponseChunk>,
  codec: GeminiToolCodec,
  options: { readonly explicitMaxTokens?: boolean | undefined } = {},
): AsyncGenerator<ResponseStreamEvent> {
  let started = false;
  let responseId = '';
  let latestUsage: ModelUsage | null = null;
  let lastFinishReason: string | undefined;
  let blockReason: string | undefined;
  let receivedChunk = false;

  const output: StreamOutputItem[] = [];
  let reasoningIndex = 0;
  let activeReasoning: { id: string; key: string; text: string } | null = null;
  let activeMessage: { id: string; text: string; thoughtSignature?: string } | null = null;
  const searchCalls = new Map<string, PendingSearchCall>();
  let groundingQueries: string[] = [];
  let groundingSources: { readonly url: string; readonly title?: string }[] = [];

  const flushReasoning = (): ModelActivity | null => {
    if (!activeReasoning) return null;
    const finished = activeReasoning;
    activeReasoning = null;
    if (!finished.text.trim()) return null;
    output.push({
      type: 'reasoning',
      id: finished.id,
      content: [{ type: 'input_text', text: finished.text }],
    });
    return {
      type: 'reasoning_summary_done',
      key: finished.key,
      text: finished.text,
    };
  };

  const flushMessage = (): void => {
    if (!activeMessage) return;
    const finished = activeMessage;
    activeMessage = null;
    if (!finished.text) return;
    output.push({
      type: 'message',
      id: finished.id,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: finished.text }],
      ...(finished.thoughtSignature
        ? { providerData: { [THOUGHT_SIGNATURE_KEY]: finished.thoughtSignature } }
        : {}),
    });
  };

  for await (const chunk of chunks) {
    receivedChunk = true;
    if (!started) {
      started = true;
      yield { type: 'response_started' };
    }
    if (chunk.responseId) responseId = chunk.responseId;
    const usage = extractGeminiUsage(chunk.usageMetadata);
    if (usage) latestUsage = usage;
    if (chunk.promptFeedback?.blockReason) {
      blockReason = chunk.promptFeedback.blockReason;
    }

    const candidate = chunk.candidates?.[0];
    if (!candidate) continue;
    if (candidate.finishReason) lastFinishReason = candidate.finishReason;

    if (candidate.groundingMetadata) {
      const queries = readStringArray(candidate.groundingMetadata.webSearchQueries);
      if (queries.length > 0) groundingQueries = queries;
      const sources = extractGroundingSources(candidate.groundingMetadata);
      if (sources.length > 0) groundingSources = sources;
    }

    for (const part of candidate.content?.parts ?? []) {
      if (part.thought === true) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          if (!activeReasoning) {
            const id = `gemini_reasoning_${reasoningIndex}`;
            activeReasoning = { id, key: `${id}:0`, text: '' };
            reasoningIndex += 1;
          }
          activeReasoning.text += part.text;
          const activity: ModelActivity = {
            type: 'reasoning_summary_delta',
            key: activeReasoning.key,
            delta: part.text,
          };
          yield { type: 'model', event: activity };
        }
        continue;
      }

      if (part.toolCall) {
        const doneReasoning = flushReasoning();
        if (doneReasoning) yield { type: 'model', event: doneReasoning };
        flushMessage();
        const id = part.toolCall.id || `gemini_search_${crypto.randomUUID()}`;
        const queries = readStringArray(part.toolCall.args?.queries);
        const rawPart: GeminiPart = {
          toolCall: structuredClone(part.toolCall),
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        };
        const existing = searchCalls.get(id);
        if (existing) {
          existing.queries.push(...queries);
          existing.rawParts.push(rawPart);
        } else {
          searchCalls.set(id, { id, queries, rawParts: [rawPart], emitted: false });
        }
        continue;
      }

      if (part.toolResponse) {
        const id =
          part.toolResponse.id ||
          [...searchCalls.keys()].at(-1) ||
          `gemini_search_${crypto.randomUUID()}`;
        const pending = searchCalls.get(id) ?? {
          id,
          queries: [],
          rawParts: [],
          emitted: false,
        };
        pending.rawParts.push({
          toolResponse: structuredClone(part.toolResponse),
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        });
        if (!pending.emitted) {
          pending.emitted = true;
          searchCalls.set(id, pending);
          const item = createHostedWebSearchItem(
            id,
            pending.queries,
            groundingSources,
            pending.rawParts,
          );
          const index = output.length;
          output.push(item);
          const activity: ModelActivity = { type: 'hosted_tool_done', index, item };
          yield { type: 'model', event: activity };
        }
        continue;
      }

      if (part.functionCall) {
        const doneReasoning = flushReasoning();
        if (doneReasoning) yield { type: 'model', event: doneReasoning };
        flushMessage();

        const decoded = codec.decode(part.functionCall.name);
        const callId = part.functionCall.id || `call_${crypto.randomUUID()}`;
        const args = JSON.stringify(part.functionCall.args ?? {});
        output.push({
          type: 'function_call',
          id: callId,
          callId,
          name: decoded.name,
          ...(decoded.namespace ? { namespace: decoded.namespace } : {}),
          arguments: args,
          status: 'completed',
          ...(part.thoughtSignature
            ? { providerData: { [THOUGHT_SIGNATURE_KEY]: part.thoughtSignature } }
            : {}),
        });
        continue;
      }

      if (typeof part.text === 'string') {
        if (part.text.length > 0) {
          const doneReasoning = flushReasoning();
          if (doneReasoning) yield { type: 'model', event: doneReasoning };
          activeMessage ??= { id: `gemini_msg_${crypto.randomUUID()}`, text: '' };
          activeMessage.text += part.text;
          yield {
            type: 'output_text_delta',
            itemId: activeMessage.id,
            delta: part.text,
          };
        }
        if (part.thoughtSignature) {
          if (activeMessage) {
            activeMessage.thoughtSignature = part.thoughtSignature;
          } else {
            const lastAssistant = [...output]
              .reverse()
              .find((item) => item.type === 'message' && item.role === 'assistant');
            if (lastAssistant && lastAssistant.type === 'message') {
              lastAssistant.providerData = {
                ...lastAssistant.providerData,
                [THOUGHT_SIGNATURE_KEY]: part.thoughtSignature,
              };
            }
          }
        }
      }
    }
  }

  const doneReasoning = flushReasoning();
  if (doneReasoning) yield { type: 'model', event: doneReasoning };
  flushMessage();

  // Emit grounding search metadata if Gemini ran Google Search without explicit toolCall/toolResponse parts.
  const emittedSearch = [...searchCalls.values()].some((entry) => entry.emitted);
  if (!emittedSearch && groundingQueries.length > 0) {
    const id = `gemini_search_${crypto.randomUUID()}`;
    const item = createHostedWebSearchItem(id, groundingQueries, groundingSources);
    const index = output.length;
    output.push(item);
    const activity: ModelActivity = { type: 'hosted_tool_done', index, item };
    yield { type: 'model', event: activity };
  }

  const BLOCKED_FINISH_REASONS = new Set([
    'SAFETY',
    'RECITATION',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'NO_IMAGE',
  ]);

  if (!receivedChunk) {
    throw providerErrorFromCode('TRANSIENT', { transientStage: 'stream_interrupted' });
  }
  if (
    blockReason !== undefined ||
    (lastFinishReason !== undefined && BLOCKED_FINISH_REASONS.has(lastFinishReason))
  ) {
    throw providerErrorFromCode('INVALID_RESPONSE', {
      invalidResponseStage: 'model_turn',
      usage: latestUsage,
    });
  }
  if (
    lastFinishReason === 'MALFORMED_FUNCTION_CALL' ||
    lastFinishReason === 'UNEXPECTED_TOOL_CALL'
  ) {
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'upstream_error',
      usage: latestUsage,
    });
  }
  if (lastFinishReason === 'MAX_TOKENS') {
    const hasFunctionCalls = output.some((item) => item.type === 'function_call');
    if (!options.explicitMaxTokens || hasFunctionCalls) {
      throw providerErrorFromCode('TRANSIENT', {
        transientStage: 'response_incomplete',
        usage: latestUsage,
      });
    }
  } else if (lastFinishReason === undefined || lastFinishReason === 'FINISH_REASON_UNSPECIFIED') {
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'stream_interrupted',
      usage: latestUsage,
    });
  } else if (lastFinishReason !== 'STOP') {
    throw providerErrorFromCode('TRANSIENT', {
      transientStage: 'response_incomplete',
      usage: latestUsage,
    });
  }

  const inputTokens = latestUsage?.inputTokens ?? 0;
  const outputTokens = latestUsage?.outputTokens ?? 0;
  const totalTokens = latestUsage?.totalTokens ?? inputTokens + outputTokens;

  yield {
    type: 'response_done',
    response: {
      id: responseId || `gemini_resp_${crypto.randomUUID()}`,
      usage: {
        requests: 1,
        inputTokens,
        outputTokens,
        totalTokens,
      },
      ...(latestUsage ? { rawUsage: { ...latestUsage } } : {}),
      output,
    },
  };
}
