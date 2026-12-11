import type { AgentInputItem, Model, ModelRequest } from '@openai/agents-core';
import { qualifiedToolName } from '../shared/tool-name';
import type { ModelUsage } from './model-events';
import type { Provider } from './provider';
import { isProviderError, providerErrorFromCode } from './provider-error';

export const SUMMARY_COMPACTION_SYSTEM_INSTRUCTIONS =
  'You compact conversation history into a concise, factual continuation brief. Do not invoke any tools.';

export const SUMMARY_COMPACTION_PROMPT =
  'Summarize the conversation above into a concise, factual continuation brief for resuming the task. ' +
  'Preserve the user goal, constraints, completed actions, key findings (URLs, IDs, data), and pending next steps. ' +
  'Output only the summary text without calling any tools.';

export const MIN_COMPACTION_BUDGET_CHARS = 1_024;
export const MAX_COMPACTION_ATTEMPTS = 6;

const MAX_PRESERVED_TAIL_UNITS = 2;
const TRUNCATION_MARKER = '\n...[truncated for compaction]...\n';
const IMAGE_WEIGHT_FLOOR_CHARS = 2_048;

export interface SummaryCompactionPlan {
  readonly compactionInput: AgentInputItem[];
  readonly preservedTail: AgentInputItem[];
  readonly estimatedRequestChars: number;
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_MARKER.length + 24) {
    return text.slice(0, maxChars);
  }
  const available = maxChars - TRUNCATION_MARKER.length;
  const headChars = Math.max(12, Math.floor(available * 0.7));
  const tailChars = Math.max(0, available - headChars);
  return `${text.slice(0, headChars)}${TRUNCATION_MARKER}${tailChars > 0 ? text.slice(text.length - tailChars) : ''}`;
}

function estimateMediaChars(media: unknown): number {
  if (typeof media === 'string') {
    return Math.max(media.length, IMAGE_WEIGHT_FLOOR_CHARS);
  }
  if (typeof media === 'object' && media !== null) {
    if ('data' in media) {
      if (typeof media.data === 'string') {
        return Math.max(media.data.length, IMAGE_WEIGHT_FLOOR_CHARS);
      }
      if (media.data instanceof Uint8Array) {
        return Math.max(Math.ceil(media.data.length * 1.37), IMAGE_WEIGHT_FLOOR_CHARS);
      }
    }
    if ('url' in media && typeof media.url === 'string') {
      return Math.max(media.url.length, IMAGE_WEIGHT_FLOOR_CHARS);
    }
  }
  return IMAGE_WEIGHT_FLOOR_CHARS;
}

export function estimateInputItemChars(item: AgentInputItem): number {
  if (item.type === 'message' || (!item.type && 'role' in item)) {
    if (typeof item.content === 'string') return item.content.length + 32;
    let total = 32;
    for (const part of item.content) {
      if (part.type === 'input_text' || part.type === 'output_text') {
        total += part.text.length;
      } else if (part.type === 'refusal') {
        total += part.refusal.length;
      } else if (part.type === 'input_image') {
        total += estimateMediaChars(part.image);
      } else if (part.type === 'input_file') {
        total += estimateMediaChars(part.file);
      } else {
        total += 64;
      }
    }
    return total;
  }
  if (item.type === 'function_call') {
    return item.name.length + (item.namespace?.length ?? 0) + item.arguments.length + 64;
  }
  if (item.type === 'function_call_result') {
    let total = item.name.length + (item.namespace?.length ?? 0) + 64;
    if (typeof item.output === 'string') {
      total += item.output.length;
    } else if (!Array.isArray(item.output)) {
      if (item.output.type === 'text') total += item.output.text.length;
      else if (item.output.type === 'image') total += estimateMediaChars(item.output.image);
      else if (item.output.type === 'file') total += estimateMediaChars(item.output.file);
    } else {
      for (const part of item.output) {
        if (part.type === 'input_text') total += part.text.length;
        else if (part.type === 'input_image') total += estimateMediaChars(part.image);
        else if (part.type === 'input_file') total += estimateMediaChars(part.file);
      }
    }
    return total;
  }
  if (item.type === 'reasoning') {
    let total = 32;
    for (const part of item.content) {
      if (part.type === 'input_text') total += part.text.length;
    }
    return total;
  }
  if (item.type === 'hosted_tool_call') {
    try {
      return JSON.stringify(item.providerData ?? {}).length + item.name.length + 48;
    } catch {
      return item.name.length + 128;
    }
  }
  return 128;
}

function estimateItemsChars(items: readonly AgentInputItem[]): number {
  let total = 0;
  for (const item of items) {
    total += estimateInputItemChars(item);
  }
  return total;
}

type MessageInputItem = Extract<AgentInputItem, { role: string }>;

function renderMessageText(content: MessageInputItem['content']): string {
  if (typeof content === 'string') return content;
  const segments: string[] = [];
  for (const part of content) {
    if (part.type === 'input_text' || part.type === 'output_text') {
      if (part.text.trim()) segments.push(part.text);
    } else if (part.type === 'refusal') {
      if (part.refusal.trim()) segments.push(part.refusal);
    } else if (part.type === 'input_image') {
      segments.push('[image omitted]');
    } else if (part.type === 'input_file') {
      segments.push('[file omitted]');
    }
  }
  return segments.join('\n');
}

function renderFunctionResultText(
  output: Extract<AgentInputItem, { type: 'function_call_result' }>['output'],
): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) {
    if (output.type === 'text') return output.text;
    if (output.type === 'image') return '[image omitted]';
    if (output.type === 'file') return '[file omitted]';
    return '';
  }
  const segments: string[] = [];
  for (const part of output) {
    if (part.type === 'input_text') {
      if (part.text.trim()) segments.push(part.text);
    } else if (part.type === 'input_image') {
      segments.push('[image omitted]');
    } else if (part.type === 'input_file') {
      segments.push('[file omitted]');
    }
  }
  return segments.join('\n');
}

function renderUnitForSummary(unit: readonly AgentInputItem[], maxChars: number): string {
  const lines: string[] = [];
  for (const item of unit) {
    if (item.type === 'reasoning') continue;
    if (item.type === 'message' || (!item.type && 'role' in item)) {
      const roleLabel =
        item.role === 'user' ? 'User' : item.role === 'assistant' ? 'Assistant' : 'System';
      const body = renderMessageText(item.content).trim();
      if (body) lines.push(`${roleLabel}: ${body}`);
      continue;
    }
    if (item.type === 'function_call') {
      const fullName = qualifiedToolName(item.name, item.namespace);
      lines.push(`Tool call ${fullName}: ${item.arguments}`);
      continue;
    }
    if (item.type === 'function_call_result') {
      const fullName = qualifiedToolName(item.name, item.namespace);
      const body = renderFunctionResultText(item.output).trim() || '(empty)';
      lines.push(`Tool result ${fullName}: ${body}`);
      continue;
    }
    if (item.type === 'hosted_tool_call') {
      const action =
        typeof item.providerData?.action === 'object' && item.providerData.action !== null
          ? (item.providerData.action as Record<string, unknown>)
          : undefined;
      const query = typeof action?.query === 'string' ? action.query : undefined;
      lines.push(
        query ? `Hosted tool ${item.name}: query="${query}"` : `Hosted tool ${item.name} completed`,
      );
    }
  }
  return truncateText(lines.join('\n'), maxChars);
}

/**
 * Groups items into atomic turns so a function_call batch is never split from
 * its matching function_call_result items.
 */
export function groupCompactionUnits(items: readonly AgentInputItem[]): AgentInputItem[][] {
  const units: AgentInputItem[][] = [];
  let index = 0;

  while (index < items.length) {
    const item = items[index];
    if (!item) break;
    if (
      item.type === 'reasoning' ||
      item.type === 'hosted_tool_call' ||
      item.type === 'function_call'
    ) {
      const unit: AgentInputItem[] = [];
      const openCallIds = new Set<string>();
      while (index < items.length) {
        const current = items[index];
        if (!current) break;
        if (current.type === 'reasoning' || current.type === 'hosted_tool_call') {
          if (openCallIds.size > 0) break;
          unit.push(current);
          index += 1;
          continue;
        }
        if (current.type === 'function_call') {
          unit.push(current);
          openCallIds.add(current.callId);
          index += 1;
          continue;
        }
        if (current.type === 'function_call_result') {
          if (openCallIds.has(current.callId)) {
            unit.push(current);
            openCallIds.delete(current.callId);
            index += 1;
            if (openCallIds.size === 0) break;
            continue;
          }
          break;
        }
        if (current.type === 'message' && current.role === 'assistant' && openCallIds.size === 0) {
          unit.push(current);
          index += 1;
          break;
        }
        break;
      }
      if (unit.length > 0) {
        units.push(unit);
        continue;
      }
    }
    units.push([item]);
    index += 1;
  }

  return units;
}

function hasBalancedToolCalls(items: readonly AgentInputItem[]): boolean {
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const item of items) {
    if (item.type === 'function_call') callIds.add(item.callId);
    else if (item.type === 'function_call_result') resultIds.add(item.callId);
  }
  if (callIds.size !== resultIds.size) return false;
  for (const id of callIds) {
    if (!resultIds.has(id)) return false;
  }
  return true;
}

function endsWithUserTurn(items: readonly AgentInputItem[]): boolean {
  const last = items.at(-1);
  if (!last) return false;
  if (last.type === 'function_call_result') return true;
  return (last.type === 'message' || (!last.type && 'role' in last)) && last.role === 'user';
}

function findGoalUnitIndex(units: readonly (readonly AgentInputItem[])[]): number {
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (
      unit?.some(
        (item) =>
          (item.type === 'message' || (!item.type && 'role' in item)) && item.role === 'user',
      )
    ) {
      return index;
    }
  }
  return 0;
}

export function planSummaryCompaction(
  baseInput: readonly AgentInputItem[],
  budgetChars: number,
  forceBounded: boolean,
): SummaryCompactionPlan {
  const units = groupCompactionUnits(baseInput);
  const originalChars = estimateItemsChars(baseInput);
  const goalIndex = findGoalUnitIndex(units);
  const effectiveBudget = Math.max(MIN_COMPACTION_BUDGET_CHARS, budgetChars);

  const shouldPreserveTail =
    units.length >= 2 && (forceBounded || originalChars > effectiveBudget || units.length >= 4);

  let tailUnitCount = 0;
  if (shouldPreserveTail) {
    const tailBudgetChars = Math.min(
      Math.floor(effectiveBudget * 0.25),
      Math.floor(originalChars * 0.35),
    );
    let tailChars = 0;
    const candidateTail: AgentInputItem[][] = [];
    for (
      let index = units.length - 1;
      index > goalIndex && candidateTail.length < MAX_PRESERVED_TAIL_UNITS;
      index -= 1
    ) {
      const unit = units[index];
      if (!unit || !hasBalancedToolCalls(unit)) break;
      const unitChars = estimateItemsChars(unit);
      if (tailChars + unitChars > tailBudgetChars) break;
      candidateTail.unshift(unit);
      tailChars += unitChars;
    }
    const flattened = candidateTail.flat();
    if (flattened.length > 0 && hasBalancedToolCalls(flattened) && endsWithUserTurn(flattened)) {
      tailUnitCount = candidateTail.length;
    }
  }

  const summarizeUnits = units.slice(0, units.length - tailUnitCount);
  const preservedTail = tailUnitCount > 0 ? units.slice(units.length - tailUnitCount).flat() : [];

  const promptOverhead =
    SUMMARY_COMPACTION_PROMPT.length + SUMMARY_COMPACTION_SYSTEM_INSTRUCTIONS.length + 96;
  const summarizeBudgetChars = Math.max(256, effectiveBudget - promptOverhead);

  const renderedUnits = summarizeUnits.map((unit) =>
    renderUnitForSummary(unit, Math.max(256, Math.floor(summarizeBudgetChars * 0.6))),
  );
  const fullTranscript = renderedUnits.filter((entry) => entry.length > 0).join('\n\n');

  let transcript: string;
  if (fullTranscript.length <= summarizeBudgetChars) {
    transcript = fullTranscript;
  } else {
    const safeGoalIndex = Math.min(goalIndex, Math.max(0, summarizeUnits.length - 1));
    const goalBudget = Math.max(
      128,
      Math.min(Math.floor(summarizeBudgetChars * 0.35), summarizeBudgetChars),
    );
    const goalUnit = summarizeUnits[safeGoalIndex];
    const goalText = goalUnit ? renderUnitForSummary(goalUnit, goalBudget) : '';

    const segmentsAfterGoal: string[] = [];
    const markerReserve = 96;
    let remaining = Math.max(0, summarizeBudgetChars - goalText.length - markerReserve);
    let keptAfterGoal = 0;
    const candidateIndices: number[] = [];
    for (let index = summarizeUnits.length - 1; index >= 0; index -= 1) {
      if (index === safeGoalIndex) continue;
      candidateIndices.push(index);
    }

    for (const index of candidateIndices) {
      if (remaining < 96) break;
      const candidateUnit = summarizeUnits[index];
      if (!candidateUnit) continue;
      const perUnitCap = Math.max(96, Math.min(remaining, Math.floor(summarizeBudgetChars * 0.45)));
      const rendered = renderUnitForSummary(candidateUnit, perUnitCap);
      if (!rendered) continue;
      if (rendered.length + 2 > remaining) {
        if (segmentsAfterGoal.length === 0) {
          const clipped = truncateText(rendered, remaining);
          if (clipped) {
            segmentsAfterGoal.push(clipped);
            keptAfterGoal += 1;
          }
        }
        break;
      }
      segmentsAfterGoal.push(rendered);
      remaining -= rendered.length + 2;
      keptAfterGoal += 1;
    }

    const omittedCount = Math.max(0, candidateIndices.length - keptAfterGoal);
    const parts: string[] = [];
    if (goalText) parts.push(goalText);
    if (omittedCount > 0) {
      parts.push(`[... ${omittedCount} earlier turn(s) omitted to fit compaction budget ...]`);
    }
    for (let index = segmentsAfterGoal.length - 1; index >= 0; index -= 1) {
      const segment = segmentsAfterGoal[index];
      if (segment) parts.push(segment);
    }
    transcript = truncateText(parts.join('\n\n'), summarizeBudgetChars);
  }

  const promptText = transcript
    ? `Conversation history to compact:\n\n${transcript}\n\n${SUMMARY_COMPACTION_PROMPT}`
    : SUMMARY_COMPACTION_PROMPT;

  const compactionInput: AgentInputItem[] = [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: promptText }],
    },
  ];

  return {
    compactionInput,
    preservedTail,
    estimatedRequestChars: promptText.length + SUMMARY_COMPACTION_SYSTEM_INSTRUCTIONS.length,
  };
}

/** Runs bounded summary-based compaction for providers without a native compaction endpoint. */
export async function runSummaryCompaction(
  model: Model,
  request: ModelRequest,
  contextWindow: number,
  extractUsage: (rawUsage: Record<string, unknown> | undefined) => ModelUsage | null,
): Promise<Awaited<ReturnType<Provider['compact']>>> {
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

  let budgetChars = Math.max(MIN_COMPACTION_BUDGET_CHARS, Math.floor(contextWindow * 1.5));
  let forceBounded = false;

  for (let attempt = 0; attempt < MAX_COMPACTION_ATTEMPTS; attempt += 1) {
    request.signal?.throwIfAborted();
    const plan = planSummaryCompaction(baseInput, budgetChars, forceBounded);
    try {
      const response = await model.getResponse({
        ...request,
        systemInstructions: SUMMARY_COMPACTION_SYSTEM_INSTRUCTIONS,
        input: plan.compactionInput,
        tools: [],
        handoffs: [],
        outputType: 'text',
        modelSettings: {
          ...request.modelSettings,
          toolChoice: 'none',
          preserveRawUsage: true,
        },
      });
      const usage = extractUsage(response.rawUsage);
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
      const summaryItem: AgentInputItem = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `[Context Summary]\n\n${summary}` }],
      };
      return {
        items: [summaryItem, ...plan.preservedTail],
        usage,
      };
    } catch (error) {
      if (
        isProviderError(error) &&
        error.code === 'CONTEXT_LIMIT' &&
        attempt + 1 < MAX_COMPACTION_ATTEMPTS
      ) {
        const nextBudgetChars = Math.max(
          MIN_COMPACTION_BUDGET_CHARS,
          Math.floor(Math.min(budgetChars, plan.estimatedRequestChars) * 0.5),
        );
        if (nextBudgetChars < plan.estimatedRequestChars) {
          budgetChars = nextBudgetChars;
          forceBounded = true;
          continue;
        }
      }
      throw error;
    }
  }
  throw providerErrorFromCode('CONTEXT_LIMIT');
}
