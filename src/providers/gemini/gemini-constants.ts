export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash';
export const GEMINI_DEFAULT_REASONING_EFFORT = 'medium';
export const GEMINI_REQUEST_TIMEOUT_MS = 90_000;
export const GEMINI_CATALOG_TIMEOUT_MS = 20_000;
export const GEMINI_CATALOG_TTL_MS = 300_000;
export const GEMINI_DEFAULT_CONTEXT_WINDOW = 1_048_576;

const NON_CHAT_MODEL_PATTERN =
  /(?:^|-)(?:tts|image|transcribe|robotics|computer-use|embedding|aqa|vision|audio|native-audio|live|nano-banana|omni)(?:-|$)/i;

const LEGACY_BUDGET_MODEL_PATTERN = /^gemini-2\.5-/i;
const PRO_TIER_MODEL_PATTERN = /(?:^|-)pro(?:-|$)/i;
const MINIMAL_THINKING_MODEL_PATTERN =
  /^(?:gemini-3-flash|gemini-3\.[0-6]-flash|gemini-flash-lite-latest)(?:-|$)/i;
const XHIGH_THINKING_MODEL_PATTERN = /^gemini-4-(?:neon|hydrogen)(?:-|$)/i;
const NO_XHIGH_THINKING_MODEL_PATTERN =
  /^(?:gemini-3(?:\.|-)|gemini-4-(?:argon|carbon)(?:-|$)|gemini-(?:flash|flash-lite|pro)-latest$)/i;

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

export function requiresThoughtSignatureForFunctionCalls(modelId: string): boolean {
  return !isLegacyBudgetModel(modelId);
}

export function supportsGeminiToolCombination(modelId: string): boolean {
  return /^gemini-(?:3(?:\.|-)|4-)/i.test(normalizeGeminiModelId(modelId));
}

export function isProTierModel(modelId: string): boolean {
  return PRO_TIER_MODEL_PATTERN.test(normalizeGeminiModelId(modelId));
}

export function supportsMinimalThinkingLevel(modelId: string): boolean {
  return MINIMAL_THINKING_MODEL_PATTERN.test(normalizeGeminiModelId(modelId));
}

export function supportsXHighThinkingLevel(modelId: string): boolean {
  const normalized = normalizeGeminiModelId(modelId);
  if (XHIGH_THINKING_MODEL_PATTERN.test(normalized)) return true;
  return !NO_XHIGH_THINKING_MODEL_PATTERN.test(normalized);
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
  const efforts: string[] = [];
  if (supportsMinimalThinkingLevel(normalized)) efforts.push('minimal');
  efforts.push('low', 'medium', 'high');
  if (XHIGH_THINKING_MODEL_PATTERN.test(normalized)) efforts.push('xhigh');
  return { defaultEffort: 'medium', efforts };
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
    if (effort === 'high' || effort === 'xhigh' || effort === 'extra_high' || effort === 'max') {
      return { thinkingBudget: 24576, includeThoughts: true };
    }
    return { thinkingBudget: 8192, includeThoughts: true };
  }
  if (effort === 'none' || effort === 'minimal') {
    return {
      thinkingLevel: supportsMinimalThinkingLevel(normalized) ? 'MINIMAL' : 'LOW',
      includeThoughts: true,
    };
  }
  if (effort === 'low') return { thinkingLevel: 'LOW', includeThoughts: true };
  if (effort === 'high') return { thinkingLevel: 'HIGH', includeThoughts: true };
  if (effort === 'xhigh' || effort === 'extra_high' || effort === 'max') {
    return {
      thinkingLevel: supportsXHighThinkingLevel(normalized) ? 'XHIGH' : 'HIGH',
      includeThoughts: true,
    };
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
  if (id.startsWith('gemini-2.5-')) return 6;
  return 7;
}

export function compareGeminiModels(leftId: string, rightId: string): number {
  const rankDiff = modelSortRank(leftId) - modelSortRank(rightId);
  return rankDiff !== 0 ? rankDiff : leftId.localeCompare(rightId);
}
