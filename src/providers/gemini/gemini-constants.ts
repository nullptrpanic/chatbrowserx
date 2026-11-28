export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash';
export const GEMINI_DEFAULT_REASONING_EFFORT = 'medium';
export const GEMINI_REQUEST_TIMEOUT_MS = 90_000;
export const GEMINI_CATALOG_TIMEOUT_MS = 20_000;
export const GEMINI_CATALOG_TTL_MS = 300_000;
export const GEMINI_DEFAULT_CONTEXT_WINDOW = 1_048_576;

const NON_CHAT_MODEL_PATTERN =
  /(?:^|-)(?:tts|image|transcribe|robotics|computer-use|embedding|aqa|vision|audio|native-audio|live|nano-banana)(?:-|$)/i;

const LEGACY_BUDGET_MODEL_PATTERN = /^gemini-2\.5-/i;
const PRO_TIER_MODEL_PATTERN = /(?:^|-)pro(?:-|$)/i;

export interface GeminiReasoningProfile {
  readonly defaultEffort: string;
  readonly efforts: readonly string[];
}

export function normalizeGeminiModelId(name: string): string {
  return name.trim().replace(/^models\//, '');
}

export function isChatCapableGeminiModel(id: string): boolean {
  const normalized = normalizeGeminiModelId(id);
  return normalized.startsWith('gemini-') && !NON_CHAT_MODEL_PATTERN.test(normalized);
}

export function isLegacyBudgetModel(modelId: string): boolean {
  return LEGACY_BUDGET_MODEL_PATTERN.test(normalizeGeminiModelId(modelId));
}

export function isProTierModel(modelId: string): boolean {
  return PRO_TIER_MODEL_PATTERN.test(normalizeGeminiModelId(modelId));
}

export function reasoningProfileForModel(
  modelId: string,
  thinking?: boolean,
): GeminiReasoningProfile {
  if (thinking === false) {
    return { defaultEffort: 'none', efforts: ['none'] };
  }
  const normalized = normalizeGeminiModelId(modelId);
  if (isLegacyBudgetModel(normalized)) {
    return isProTierModel(normalized)
      ? { defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] }
      : { defaultEffort: 'medium', efforts: ['none', 'low', 'medium', 'high'] };
  }
  return isProTierModel(normalized)
    ? { defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] }
    : { defaultEffort: 'medium', efforts: ['minimal', 'low', 'medium', 'high'] };
}

export function buildThinkingConfig(
  modelId: string,
  reasoningEffort: string,
): Record<string, unknown> | undefined {
  const effort = reasoningEffort.trim().toLowerCase();
  if (!effort) return undefined;
  const normalized = normalizeGeminiModelId(modelId);
  if (isLegacyBudgetModel(normalized)) {
    if (effort === 'none' || effort === 'minimal') {
      return isProTierModel(normalized)
        ? { thinkingBudget: 1024, includeThoughts: true }
        : { thinkingBudget: 0 };
    }
    if (effort === 'low') return { thinkingBudget: 1024, includeThoughts: true };
    if (effort === 'high' || effort === 'xhigh' || effort === 'max') {
      return { thinkingBudget: 24576, includeThoughts: true };
    }
    return { thinkingBudget: 8192, includeThoughts: true };
  }
  if (effort === 'none' || effort === 'minimal') {
    return {
      thinkingLevel: isProTierModel(normalized) ? 'LOW' : 'MINIMAL',
      includeThoughts: true,
    };
  }
  if (effort === 'low') return { thinkingLevel: 'LOW', includeThoughts: true };
  if (effort === 'high' || effort === 'xhigh' || effort === 'max') {
    return { thinkingLevel: 'HIGH', includeThoughts: true };
  }
  return { thinkingLevel: 'MEDIUM', includeThoughts: true };
}

function modelSortRank(id: string): number {
  if (id === GEMINI_DEFAULT_MODEL) return 0;
  if (id === 'gemini-3.5-flash-lite') return 1;
  if (id.startsWith('gemini-4-')) return 2;
  if (id.startsWith('gemini-3.')) return 3;
  if (id.startsWith('gemini-3-')) return 4;
  if (id.endsWith('-latest')) return 5;
  if (id.startsWith('gemini-omni-')) return 6;
  if (id.startsWith('gemini-2.5-')) return 7;
  return 8;
}

export function compareGeminiModels(leftId: string, rightId: string): number {
  const rankDiff = modelSortRank(leftId) - modelSortRank(rightId);
  return rankDiff !== 0 ? rankDiff : leftId.localeCompare(rightId);
}
