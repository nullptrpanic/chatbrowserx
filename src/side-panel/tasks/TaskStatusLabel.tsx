import type { Translator } from '../../shared/i18n/i18n';
import type { MessageKey } from '../../shared/i18n/messages.zh-CN';
import type { PanelTaskStatus } from '../../shared/protocol/panel-types';

const statusKeys: Readonly<Record<PanelTaskStatus, MessageKey>> = {
  queued: 'taskQueued',
  planning: 'taskPlanning',
  waiting_for_auth: 'taskWaitingAuth',
  paused: 'taskPaused',
  completed: 'taskCompleted',
  failed: 'taskFailed',
  cancelled: 'taskCancelled',
};

const eventKeys = new Map<string, MessageKey>([
  ['context_compaction_started', 'taskCompacting'],
  ['context.compacted', 'taskCompacted'],
  ['context_compaction_failed', 'taskCompactionFailed'],
  ['task.queued', 'taskQueued'],
  ['planning.started', 'taskPlanning'],
  ['planning.retrying', 'taskPlanning'],
  ['reasoning.summary-recorded', 'taskReasoningSummaryRecorded'],
  ['tool.call-recorded', 'taskToolCallRecorded'],
  ['tool.result-recorded', 'taskToolResultRecorded'],
  ['provider.continuation-invalidated', 'taskContinuationRecovered'],
  ['task.supplements-applied', 'taskSupplementsApplied'],
  ['task.auth-required', 'taskWaitingAuth'],
  ['task.paused', 'taskPaused'],
  ['task.resumed', 'taskQueued'],
  ['task.retried', 'taskRetried'],
  ['task.completed', 'taskCompleted'],
  ['task.failed', 'taskFailed'],
  ['task.cancelled', 'taskCancelled'],
]);

/** Returns the localized human-readable status for one durable task state. */
export function taskStatusLabel(status: PanelTaskStatus, t: Translator): string {
  return t(statusKeys[status]);
}

/** Returns a localized user-facing label for one internal durable event discriminator. */
export function taskEventLabel(type: string, t: Translator): string {
  return t(eventKeys.get(type) ?? 'taskUnknownEvent');
}

/** Renders one semantic task status dot and localized label. */
export function TaskStatusLabel({ status, t }: { status: PanelTaskStatus; t: Translator }) {
  return (
    <span className={`task-status task-status-${status}`}>
      <span className="task-status-dot" aria-hidden="true" />
      {taskStatusLabel(status, t)}
    </span>
  );
}
