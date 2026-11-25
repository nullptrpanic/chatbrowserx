import type {
  PersistedTaskDetailWindow,
  PersistedTaskTimeline,
} from '../persistence/task-repository';
import type { PanelTask } from '../shared/protocol/panel-types';
import type { MessageRecord, MessageSourcePage } from './message-types';
import type { TaskEvent } from './task-types';
import type { MaterializedToolResult } from './tool-result-types';

export const MAX_PANEL_MESSAGES = 500;
export const MAX_PANEL_EVENTS = 100;
const MAX_PANEL_TOOL_ARGUMENTS = 20_000;
const MAX_PANEL_TOOL_OUTPUT = 100_000;
export const MAX_PANEL_SUPPLEMENTS = 100;
const MAX_SOURCE_FAVICON_URL = 8_192;

/** Returns a supported origin and permission pattern without accepting internal browser pages. */
export function readWebOrigin(
  value: string,
): { readonly origin: string; readonly pattern: string } | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { origin: url.origin, pattern: `${url.origin}/*` };
  } catch {
    return null;
  }
}

/** Keeps only bounded favicon URLs that are safe to render in the trusted panel. */
function readFaviconUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SOURCE_FAVICON_URL) {
    return null;
  }
  if (value.startsWith('data:image/')) return value;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/** Validates and bounds one durable page snapshot before persistence or panel projection. */
export function readMessageSourcePage(
  source: MessageSourcePage | undefined,
): MessageSourcePage | undefined {
  if (source === undefined) return undefined;
  const url = source.url.slice(0, 4_096);
  const webOrigin = readWebOrigin(url);
  if (webOrigin === null) return undefined;
  const title = source.title.trim().slice(0, 500) || new URL(url).hostname;
  return {
    title,
    url,
    favIconUrl: readFaviconUrl(source.favIconUrl),
  };
}

/** Derives a compact conversation title from the first nonblank message line. */
export function conversationTitle(text: string, hasAttachments: boolean): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (line.length > 0) return line.slice(0, 60);
  return hasAttachments ? '图片任务' : '新对话';
}

interface TaskDetailIndexes {
  readonly itemCount: number;
  readonly resultIndexes: ReadonlyMap<string, number>;
  readonly supplementIndexes: ReadonlyMap<string, number>;
  readonly appliedSupplementIds: ReadonlySet<string>;
  readonly forwardedSupplementIds: ReadonlySet<string>;
}

/** Assigns stable display positions across completed tools and applied or pending supplements. */
function taskDetailIndexes(
  events: readonly TaskEvent[],
  materializedResults: readonly MaterializedToolResult[],
  supplements: readonly MessageRecord[],
): TaskDetailIndexes {
  const resultIndexes = new Map<string, number>();
  const supplementIndexes = new Map<string, number>();
  const appliedSupplementIds = new Set(
    events.flatMap((event) => (event.type === 'supplement.applied' ? [event.messageId] : [])),
  );
  const forwardedSupplementIds = new Set(
    events.flatMap((event) => (event.type === 'supplement.forwarded' ? [event.messageId] : [])),
  );
  const callIds = new Set(materializedResults.map(({ callId }) => callId));
  const supplementIds = new Set(supplements.map(({ id }) => id));
  let itemCount = 0;
  for (const event of events) {
    if (event.type === 'tool.result') {
      itemCount += 1;
      if (callIds.has(event.callId)) resultIndexes.set(event.callId, itemCount);
    } else if (event.type === 'supplement.queued') {
      itemCount += 1;
      if (supplementIds.has(event.messageId)) supplementIndexes.set(event.messageId, itemCount);
    }
  }
  if (resultIndexes.size !== materializedResults.length) {
    throw new Error('A permanent tool result is missing its TaskEvent association.');
  }
  if (supplementIndexes.size !== supplements.length) {
    throw new Error('A permanent supplement is missing its TaskEvent association.');
  }
  return {
    itemCount,
    resultIndexes,
    supplementIndexes,
    appliedSupplementIds,
    forwardedSupplementIds,
  };
}

/** Reads one index that was assigned from the same permanent task event stream. */
function requiredDetailIndex(indexes: ReadonlyMap<string, number>, id: string): number {
  const index = indexes.get(id);
  if (index === undefined) throw new Error('Task detail index is missing.');
  return index;
}

function eventDisplayType(event: TaskEvent): string {
  if (event.type === 'tool.result') return 'tool.result-recorded';
  if (event.type === 'tool.call') return 'tool.call-recorded';
  if (event.type === 'reasoning.summary') return 'reasoning.summary-recorded';
  if (event.type === 'supplement.applied' || event.type === 'supplement.queued') {
    return 'task.supplements-applied';
  }
  if (event.type === 'status.changed') return event.reason;
  return event.type;
}

function eventReason(event: TaskEvent): string {
  if (event.type === 'status.changed') return event.reason;
  if (event.type === 'tool.call') return `${event.name}_call_recorded`;
  if (event.type === 'tool.result') return `${event.callId}_result_recorded`;
  return event.type;
}

export function supplementQuote(message: MessageRecord) {
  return {
    id: message.id,
    text: message.text.slice(0, 20_000),
    attachmentIds: message.attachmentIds.slice(0, 8),
  };
}

/** Projects permanent task facts without reading or inferring from a runtime Checkpoint. */
export function projectPanelTask(
  archive: PersistedTaskTimeline | PersistedTaskDetailWindow,
  messages: readonly MessageRecord[],
  detailLevel: 'summary' | 'full',
): PanelTask {
  const { task, events, runs } = archive;
  const startReasons = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'status.changed' && !startReasons.has(event.runId)) {
      startReasons.set(event.runId, event.reason);
    }
  }
  // A new question starts a run with task.queued; retries/resumes retain the
  // previous question. Derive this from durable events, even if its message is paged out.
  const answerIds = new Map<string, string>();
  let answerId = '';
  for (const run of runs) {
    if (!answerId || !['user_retry', 'user_resume'].includes(startReasons.get(run.id) ?? '')) {
      answerId = run.id;
    }
    answerIds.set(run.id, answerId);
  }
  const allResults = 'toolResults' in archive ? archive.toolResults : [];
  const supplements = messages.filter(
    (message) => message.kind === 'supplement' && message.taskId === task.id,
  );
  const detailIndexes = taskDetailIndexes(events, allResults, supplements);
  const visibleDetailEvents = events.filter(
    (event) => event.type === 'tool.result' || event.type === 'supplement.queued',
  );
  const projectedEvents =
    detailLevel === 'full' ? visibleDetailEvents.slice(-MAX_PANEL_EVENTS) : events.slice(-1);
  const retainedCallIds = new Set(
    projectedEvents.flatMap((event) => (event.type === 'tool.result' ? [event.callId] : [])),
  );
  const retainedSupplementIds = new Set(
    projectedEvents.flatMap((event) =>
      event.type === 'supplement.queued' ? [event.messageId] : [],
    ),
  );
  const results =
    detailLevel === 'full' ? allResults.filter(({ callId }) => retainedCallIds.has(callId)) : [];
  const commentaryLinks = new Map(
    events.flatMap((event) =>
      event.type === 'assistant.commentary-linked' ? [[event.itemId, event.callId] as const] : [],
    ),
  );
  const commentaryCall = (event: Extract<TaskEvent, { type: 'assistant.commentary' }>) =>
    (event.itemId === undefined ? undefined : commentaryLinks.get(event.itemId)) ?? event.callId;
  const firstVisibleSequence =
    visibleDetailEvents.length > MAX_PANEL_EVENTS ? (projectedEvents[0]?.sequence ?? 0) : 0;
  const commentaryEvents =
    detailLevel === 'full'
      ? events
          .filter(
            (event) =>
              event.type === 'assistant.commentary' &&
              (event.sequence >= firstVisibleSequence ||
                retainedCallIds.has(commentaryCall(event) ?? '')),
          )
          .slice(-MAX_PANEL_EVENTS)
      : [];
  const projectedSupplements =
    detailLevel === 'full'
      ? supplements.filter(({ id }) => retainedSupplementIds.has(id)).slice(-MAX_PANEL_SUPPLEMENTS)
      : [];
  const lastError = runs.at(-1)?.error ?? null;
  const supplementRuns = new Map(
    events.flatMap((event) =>
      event.type === 'supplement.queued' ? [[event.messageId, event.runId] as const] : [],
    ),
  );
  const compaction = events.findLast(
    (event) =>
      event.runId === task.latestRunId &&
      (event.type === 'context.compacted' ||
        (event.type === 'status.changed' &&
          ['context_compaction_started', 'context_compaction_failed'].includes(event.reason))),
  );
  return {
    id: task.id,
    latestRunId: task.latestRunId,
    runs: runs.slice(-MAX_PANEL_MESSAGES).map((run) => ({
      id: run.id,
      answerId: answerIds.get(run.id),
      attempt: run.attempt,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      lastError:
        run.error === null
          ? null
          : {
              code: run.error.code,
              retryable: run.error.retryable,
              userMessage: run.error.userMessage,
            },
    })),
    detailLevel,
    reasoningSummary:
      events.findLast(
        (event): event is Extract<TaskEvent, { type: 'reasoning.summary' }> =>
          event.type === 'reasoning.summary' && event.runId === task.latestRunId,
      )?.summary ?? '',
    ...(compaction
      ? {
          contextCompaction:
            compaction.type === 'context.compacted'
              ? ('completed' as const)
              : compaction.type === 'status.changed' &&
                  compaction.reason === 'context_compaction_failed'
                ? ('failed' as const)
                : ('started' as const),
        }
      : {}),
    status: task.status,
    goal: task.goal,
    tabId: task.tabId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    sequence: task.lastEventSequence,
    detailItemCount: detailIndexes.itemCount,
    contextCleared: events.some((event) => event.type === 'context.cleared'),
    lastError:
      lastError === null
        ? null
        : {
            code: lastError.code,
            retryable: lastError.retryable,
            userMessage: lastError.userMessage,
          },
    events: [...projectedEvents, ...commentaryEvents]
      .sort((a, b) => a.sequence - b.sequence)
      .map((event) => {
        const callId = event.type === 'assistant.commentary' ? commentaryCall(event) : undefined;
        return {
          sequence: event.sequence,
          type: eventDisplayType(event),
          reason: eventReason(event),
          at: event.at,
          ...(event.type === 'supplement.queued'
            ? { supplementIds: [event.messageId.slice(0, 256)] }
            : {}),
          ...(event.type === 'tool.result' ? { callId: event.callId.slice(0, 256) } : {}),
          ...(detailLevel === 'full' && event.type === 'assistant.commentary'
            ? {
                commentary: {
                  text: event.text.slice(0, 20_000),
                  ...(callId ? { callId: callId.slice(0, 256) } : {}),
                },
              }
            : {}),
        };
      }),
    toolResults: results.map((result) => ({
      callId: result.callId.slice(0, 256),
      toolName: result.toolName.slice(0, 128),
      argumentsJson: result.argumentsJson.slice(0, MAX_PANEL_TOOL_ARGUMENTS),
      output: result.output.slice(0, MAX_PANEL_TOOL_OUTPUT),
      attachmentIds: [...result.attachmentIds].slice(0, 8),
      detailIndex: requiredDetailIndex(detailIndexes.resultIndexes, result.callId),
    })),
    supplements: projectedSupplements.map((message) => ({
      ...supplementQuote(message),
      runId: supplementRuns.get(message.id),
      createdAt: message.createdAt,
      applicationState: detailIndexes.appliedSupplementIds.has(message.id)
        ? 'applied'
        : detailIndexes.forwardedSupplementIds.has(message.id)
          ? 'forwarded'
          : 'pending',
      detailIndex: requiredDetailIndex(detailIndexes.supplementIndexes, message.id),
    })),
  };
}
