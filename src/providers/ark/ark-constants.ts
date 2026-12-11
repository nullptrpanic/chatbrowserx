export const ARK_API_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
export const ARK_DEFAULT_MODEL = 'doubao-seed-2-0-pro-260215';
export const ARK_DEFAULT_REASONING_EFFORT = 'medium';
export const ARK_REQUEST_TIMEOUT_MS = 90_000;
export const ARK_CATALOG_TIMEOUT_MS = 20_000;
export const ARK_CATALOG_TTL_MS = 300_000;
export const ARK_DEFAULT_CONTEXT_WINDOW = 256_000;
export const ARK_WEB_SEARCH_MAX_KEYWORDS = 3;

const EXCLUDED_STATUS_PATTERN = /^(?:deprecated|offline|stopped|deleted)$/i;
const CHAT_DOMAIN_PATTERN = /^(?:llm|vlm)$/i;
const NON_CHAT_MODEL_ID_PATTERN =
  /(?:^|-)(?:embedding|embed|seedream|seedance|tts|asr|audio|speech|3d|image-gen|video-gen|rerank)(?:-|$)/i;
const REASONING_MODEL_ID_PATTERN =
  /^(?:doubao-seed|deepseek-r1|deepseek-v3-2|kimi-k2-thinking)|-thinking(?:-|$)/i;
const NON_REASONING_MODEL_ID_PATTERN = /^doubao-(?:1-5|pro|lite)-(?!thinking)/i;
const DEFAULT_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high'] as const;
const EFFORT_ORDER: Readonly<Record<string, number>> = Object.freeze({
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
});

function sortEfforts(efforts: readonly string[]): string[] {
  return [...efforts].sort((left, right) => {
    const rankDiff = (EFFORT_ORDER[left] ?? 99) - (EFFORT_ORDER[right] ?? 99);
    return rankDiff !== 0 ? rankDiff : left.localeCompare(right);
  });
}

export interface ArkCatalogEntryInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly status?: string | undefined;
  readonly domain?: string | undefined;
  readonly context_window?: number | undefined;
  readonly token_limits?:
    | {
        readonly context_window?: number | undefined;
        readonly max_input_token_length?: number | undefined;
      }
    | undefined;
  readonly effort?:
    | {
        readonly supported_levels?: readonly string[] | undefined;
        readonly default_level?: string | undefined;
      }
    | undefined;
  readonly features?:
    | {
        readonly thinking?:
          | boolean
          | {
              readonly status?: string | undefined;
              readonly type?: string | undefined;
              readonly types?: readonly string[] | undefined;
              readonly supported?: boolean | undefined;
            }
          | undefined;
        readonly tools?:
          | {
              readonly function_calling?: boolean | undefined;
              readonly web_search?: boolean | undefined;
            }
          | undefined;
      }
    | undefined;
  readonly modalities?:
    | {
        readonly input_modalities?: readonly string[] | undefined;
        readonly output_modalities?: readonly string[] | undefined;
      }
    | undefined;
  readonly api_supported?:
    | {
        readonly responses?: boolean | undefined;
        readonly chat_completions?: boolean | undefined;
      }
    | undefined;
}

export interface ArkReasoningProfile {
  readonly defaultEffort: string;
  readonly efforts: readonly string[];
  readonly supportsReasoning: boolean;
}

export interface ArkModelMetadata {
  readonly id: string;
  readonly contextWindow: number;
  readonly defaultReasoningEffort: string;
  readonly reasoningEfforts: readonly string[];
  readonly supportsReasoning: boolean;
  readonly supportsWebSearch: boolean;
}

export function normalizeArkModelId(id: string): string {
  return id.trim();
}

export function isChatCapableArkModel(entry: ArkCatalogEntryInput): boolean {
  const id = normalizeArkModelId(entry.id);
  if (!id) return false;
  if (entry.status && EXCLUDED_STATUS_PATTERN.test(entry.status.trim())) return false;
  if (entry.api_supported?.responses === false) return false;
  if (entry.domain && entry.domain.trim().length > 0) {
    if (!CHAT_DOMAIN_PATTERN.test(entry.domain.trim())) return false;
  }
  const outputModalities = entry.modalities?.output_modalities;
  if (outputModalities && outputModalities.length > 0) {
    if (!outputModalities.some((modality) => modality.trim().toLowerCase() === 'text')) {
      return false;
    }
  }
  if (NON_CHAT_MODEL_ID_PATTERN.test(id)) return false;
  return true;
}

export function arkContextWindow(entry: ArkCatalogEntryInput): number {
  return (
    entry.token_limits?.context_window ??
    entry.context_window ??
    entry.token_limits?.max_input_token_length ??
    ARK_DEFAULT_CONTEXT_WINDOW
  );
}

export function supportsArkWebSearch(entry: ArkCatalogEntryInput): boolean {
  return entry.features?.tools?.web_search !== false;
}

export function reasoningProfileForArkModel(entry: ArkCatalogEntryInput): ArkReasoningProfile {
  const rawLevels = entry.effort?.supported_levels;
  if (rawLevels && rawLevels.length > 0) {
    const efforts = sortEfforts([
      ...new Set(rawLevels.map((level) => level.trim().toLowerCase()).filter(Boolean)),
    ]);
    if (efforts.length > 0) {
      const requestedDefault = entry.effort?.default_level?.trim().toLowerCase();
      const defaultEffort =
        requestedDefault && efforts.includes(requestedDefault)
          ? requestedDefault
          : efforts.includes('medium')
            ? 'medium'
            : (efforts[0] ?? 'medium');
      return {
        defaultEffort,
        efforts,
        supportsReasoning: efforts.some((level) => level !== 'none'),
      };
    }
  }

  const thinking = entry.features?.thinking;
  if (thinking !== undefined) {
    const types =
      typeof thinking === 'object' && Array.isArray(thinking.types)
        ? thinking.types.map((t) => t.trim().toLowerCase()).filter(Boolean)
        : undefined;
    const disabled =
      thinking === false ||
      (typeof thinking === 'object' &&
        (thinking.supported === false ||
          /^(?:disabled|unsupported|none|false)$/i.test(thinking.status ?? '') ||
          /^(?:disabled|none)$/i.test(thinking.type ?? '') ||
          (types !== undefined && !types.some((t) => t === 'enabled' || t === 'auto'))));
    if (disabled) {
      return { defaultEffort: 'none', efforts: ['none'], supportsReasoning: false };
    }
    return {
      defaultEffort: 'medium',
      efforts: [...DEFAULT_REASONING_EFFORTS],
      supportsReasoning: true,
    };
  }

  const id = normalizeArkModelId(entry.id);
  if (REASONING_MODEL_ID_PATTERN.test(id)) {
    return {
      defaultEffort: 'medium',
      efforts: [...DEFAULT_REASONING_EFFORTS],
      supportsReasoning: true,
    };
  }
  return { defaultEffort: 'none', efforts: ['none'], supportsReasoning: false };
}

/**
 * Builds the Ark Responses API `reasoning` payload (`{ effort }`).
 * Ark Responses API rejects sending both `reasoning` and `thinking` together, so only
 * `reasoning.effort` is emitted here and omitted for models that do not support reasoning.
 */
export function buildArkReasoningParam(
  modelId: string,
  reasoningEffort: string,
  metadata?: ArkModelMetadata,
): { readonly effort: string } | undefined {
  const effort = reasoningEffort.trim().toLowerCase();
  if (!effort) return undefined;

  if (metadata) {
    if (!metadata.supportsReasoning) return undefined;
    const supported = metadata.reasoningEfforts;
    if (effort === 'none') {
      if (supported.includes('none')) return { effort: 'none' };
      if (supported.includes('minimal')) return { effort: 'minimal' };
      return undefined;
    }
    if (effort === 'extra_high' || effort === 'xhigh') {
      for (const candidate of ['xhigh', 'max', 'high']) {
        if (supported.includes(candidate)) return { effort: candidate };
      }
    }
    if (effort === 'max') {
      for (const candidate of ['max', 'high']) {
        if (supported.includes(candidate)) return { effort: candidate };
      }
    }
    if (supported.includes(effort)) return { effort };
    if (metadata.defaultReasoningEffort && metadata.defaultReasoningEffort !== 'none') {
      return { effort: metadata.defaultReasoningEffort };
    }
    const firstSupported = supported.find((level) => level !== 'none');
    return firstSupported ? { effort: firstSupported } : undefined;
  }

  if (effort === 'none') return undefined;
  const normalizedId = normalizeArkModelId(modelId);
  if (!normalizedId.startsWith('ep-') && NON_REASONING_MODEL_ID_PATTERN.test(normalizedId)) {
    return undefined;
  }
  if (effort === 'extra_high') return { effort: 'xhigh' };
  return { effort };
}

function modelSortRank(id: string): number {
  if (id === ARK_DEFAULT_MODEL) return 0;
  if (id.startsWith('doubao-seed-2-')) return 1;
  if (id.startsWith('doubao-seed-1-8')) return 2;
  if (id.startsWith('doubao-seed-1-6')) return 3;
  if (id.startsWith('doubao-seed-')) return 4;
  if (id.startsWith('doubao-')) return 5;
  return 6;
}

export function compareArkModels(leftId: string, rightId: string): number {
  const rankDiff = modelSortRank(leftId) - modelSortRank(rightId);
  return rankDiff !== 0 ? rankDiff : leftId.localeCompare(rightId);
}
