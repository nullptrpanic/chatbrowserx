import { compactionItemSchema } from '../shared/protocol/compaction-item';
import type { AgentSession } from '../tasks/agent-session-types';
import type { Checkpoint } from '../tasks/checkpoint-types';
import type { Task, TaskEvent, TaskRun } from '../tasks/task-types';
import type { MaterializedToolResult, ToolResult } from '../tasks/tool-result-types';
import type { AgentSessionBackup } from './database-schema';

export function replayableSession(
  record: AgentSession | AgentSessionBackup | undefined,
): AgentSession | undefined {
  // A damaged compressed prefix cannot be dropped independently of the model window that uses it.
  // Returning no window lets the runtime reconstruct it from permanent messages and receipts.
  if (
    record &&
    'items' in record &&
    record.items.every(
      (item) => item.type !== 'compaction' || compactionItemSchema.safeParse(item).success,
    )
  ) {
    return record;
  }
  return undefined;
}

export function assertCheckpoint(task: Task, run: TaskRun, checkpoint: Checkpoint): void {
  if (
    task.latestRunId !== run.id ||
    run.taskId !== task.id ||
    run.checkpointId !== checkpoint.id ||
    checkpoint.taskId !== task.id ||
    checkpoint.runId !== run.id ||
    checkpoint.createdAt !== run.startedAt
  ) {
    throw new Error('Task, run, and checkpoint do not describe the same attempt.');
  }
}

export function sameTaskIdentity(left: Task, right: Task): boolean {
  return (
    left.id === right.id &&
    left.conversationId === right.conversationId &&
    left.ordinal === right.ordinal &&
    left.goal === right.goal &&
    left.createdAt === right.createdAt
  );
}

export function sameRunIdentity(left: TaskRun, right: TaskRun): boolean {
  return (
    left.id === right.id &&
    left.taskId === right.taskId &&
    left.attempt === right.attempt &&
    left.startedAt === right.startedAt
  );
}

export function orderedTasks(tasks: readonly Task[]): Task[] {
  return [...tasks].sort(
    (left, right) =>
      left.ordinal - right.ordinal ||
      left.createdAt - right.createdAt ||
      left.id.localeCompare(right.id),
  );
}

export function orderedRuns(runs: readonly TaskRun[]): TaskRun[] {
  return [...runs].sort(
    (left, right) => left.attempt - right.attempt || left.id.localeCompare(right.id),
  );
}

export function orderedTaskEventDelta(
  task: Task,
  afterSequence: number,
  events: readonly TaskEvent[],
): TaskEvent[] {
  if (
    !Number.isSafeInteger(afterSequence) ||
    afterSequence < 0 ||
    afterSequence > task.lastEventSequence
  ) {
    throw new Error('Task event delta boundary is invalid.');
  }
  const ordered = [...events].sort(
    (left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id),
  );
  if (
    ordered.length !== task.lastEventSequence - afterSequence ||
    ordered.some(
      (event, index) => event.taskId !== task.id || event.sequence !== afterSequence + index + 1,
    )
  ) {
    throw new Error('Task event delta records are inconsistent.');
  }
  return ordered;
}

export function validatedRuns(task: Task, runs: readonly TaskRun[]): TaskRun[] {
  const ordered = orderedRuns(runs);
  const latest = ordered.at(-1);
  if (
    latest === undefined ||
    task.latestRunId !== latest.id ||
    task.status !== latest.status ||
    ordered.some((run, index) => run.taskId !== task.id || run.attempt !== index + 1)
  ) {
    throw new Error('Task run records are inconsistent.');
  }
  return ordered;
}

export function validateEventRuns(events: readonly TaskEvent[], runs: readonly TaskRun[]): void {
  const runIds = new Set(runs.map(({ id }) => id));
  if (events.some((event) => !runIds.has(event.runId))) {
    throw new Error('Task event run association is inconsistent.');
  }
}

export function materializedResults(
  events: readonly TaskEvent[],
  storedResults: readonly ToolResult[],
  selectedCallIds?: ReadonlySet<string>,
): MaterializedToolResult[] {
  const calls = new Map<string, Extract<TaskEvent, { readonly type: 'tool.call' }>>();
  const resultEvents = new Map<string, Extract<TaskEvent, { readonly type: 'tool.result' }>>();
  for (const event of events) {
    if (event.type === 'tool.call') {
      if (calls.has(event.callId)) {
        throw new Error('Task tool-result records are inconsistent.');
      }
      calls.set(event.callId, event);
    }
    if (event.type === 'tool.result') {
      if (resultEvents.has(event.callId)) {
        throw new Error('Task tool-result records are inconsistent.');
      }
      resultEvents.set(event.callId, event);
    }
  }
  const selectedEvents =
    selectedCallIds === undefined
      ? [...resultEvents.values()]
      : [...resultEvents.values()].filter(({ callId }) => selectedCallIds.has(callId));
  const storedByCall = new Map(storedResults.map((result) => [result.callId, result]));
  if (
    storedByCall.size !== storedResults.length ||
    selectedEvents.length !== storedResults.length ||
    (selectedCallIds !== undefined && selectedCallIds.size !== selectedEvents.length)
  ) {
    throw new Error('Task tool-result records are inconsistent.');
  }
  return selectedEvents.map((resultEvent): MaterializedToolResult => {
    const result = storedByCall.get(resultEvent.callId);
    const call = calls.get(resultEvent.callId);
    if (
      result === undefined ||
      call === undefined ||
      result.taskId !== resultEvent.taskId ||
      result.runId !== resultEvent.runId ||
      call.taskId !== resultEvent.taskId ||
      call.name !== result.toolName ||
      call.sequence >= resultEvent.sequence
    ) {
      throw new Error('Task tool-result records are inconsistent.');
    }
    return { ...result, argumentsJson: call.argumentsJson };
  });
}
