import { ArrowDown, FileText, ListChecks, Search } from 'lucide-react';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Translator } from '../../shared/i18n/i18n';
import type {
  PanelMessage,
  PanelMessageSourcePage,
  PanelTask,
  PanelTaskRun,
} from '../../shared/protocol/panel-types';
import { BrandMark } from '../components/BrandMark';
import { TaskProgressCard } from '../tasks/TaskProgressCard';
import { MessageItem } from './MessageItem';
import type { AttachmentDraftClient } from './use-image-draft';

export interface ConversationViewProps {
  readonly messages: readonly PanelMessage[];
  readonly tasks: readonly PanelTask[];
  readonly task: PanelTask | null;
  readonly attachments: AttachmentDraftClient;
  readonly t: Translator;
  readonly onSuggestion: (value: string) => void;
  readonly onOpenImagePreview?: ((attachmentId: string) => Promise<boolean>) | undefined;
  readonly onOpenSourcePage?: ((source: PanelMessageSourcePage) => Promise<void>) | undefined;
  readonly onLoadTaskDetails?: ((taskId: string) => Promise<void>) | undefined;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onRetry: () => void;
  readonly onCancel: () => void;
  readonly onClearTaskContext?: ((taskId: string) => Promise<void>) | undefined;
  readonly onReply?: ((message: PanelMessage) => void) | undefined;
  readonly replyTargetId?: string | null;
}

/** Renders conversation messages, embedded durable task state, and stable near-bottom following. */
export const ConversationView = memo(function ConversationView({
  messages,
  tasks,
  task,
  attachments,
  t,
  onSuggestion,
  onOpenImagePreview,
  onOpenSourcePage,
  onLoadTaskDetails,
  onPause,
  onResume,
  onRetry,
  onCancel,
  onClearTaskContext,
  onReply,
  replyTargetId = null,
}: ConversationViewProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const contentVersion = conversationContentVersion(messages, tasks, task);
  const {
    tasksById,
    displayMessages,
    runsById,
    answerSegments,
    visibleAssistantMessageIds,
    taskHostMessageIds,
    attachedTaskIds,
  } = useMemo(() => {
    const nextTasksById = new Map(tasks.map((item) => [item.id, item]));
    const nextDisplayMessages = messagesWithRunReplies(messages, tasks);
    const nextRunsById = new Map(
      tasks.flatMap((item) => item.runs.map((run) => [taskRunKey(item.id, run.id), run] as const)),
    );
    const keyForAnswer = (message: PanelMessage) => {
      const run = nextRunsById.get(messageRunKey(message));
      return taskRunKey(message.taskId, run?.answerId ?? message.runId ?? 'default');
    };
    const nextAnswerHosts = new Map<string, string>();
    const nextAnswerSegments = new Map<string, PanelMessage[]>();
    for (const message of nextDisplayMessages) {
      const run =
        message.runId === undefined
          ? null
          : (nextRunsById.get(taskRunKey(message.taskId, message.runId)) ?? null);
      if (canHostTaskDetails(message, nextTasksById.get(message.taskId) ?? null, run)) {
        const key = keyForAnswer(message);
        nextAnswerHosts.set(key, message.id);
        const answers = nextAnswerSegments.get(key) ?? [];
        answers.push(message);
        nextAnswerSegments.set(key, answers);
      }
    }
    const nextVisibleAssistantMessageIds = new Set(nextAnswerHosts.values());
    const nextTaskHostMessageIds = new Map<string, string>();
    for (const message of nextDisplayMessages) {
      const messageTask = nextTasksById.get(message.taskId) ?? null;
      const belongsToLatestRun =
        messageTask === null ||
        messageTask.latestRunId === null ||
        message.runId === messageTask.latestRunId;
      if (
        belongsToLatestRun &&
        nextVisibleAssistantMessageIds.has(message.id) &&
        canHostTaskDetails(
          message,
          messageTask,
          message.runId === undefined
            ? null
            : (nextRunsById.get(taskRunKey(message.taskId, message.runId)) ?? null),
        )
      ) {
        nextTaskHostMessageIds.set(message.taskId, message.id);
      }
    }
    return {
      tasksById: nextTasksById,
      displayMessages: nextDisplayMessages,
      runsById: nextRunsById,
      answerSegments: nextAnswerSegments,
      visibleAssistantMessageIds: nextVisibleAssistantMessageIds,
      taskHostMessageIds: nextTaskHostMessageIds,
      attachedTaskIds: new Set(nextTaskHostMessageIds.keys()),
    };
  }, [messages, tasks]);
  const answerKey = (message: PanelMessage) => {
    const run = runsById.get(messageRunKey(message));
    return taskRunKey(message.taskId, run?.answerId ?? message.runId ?? 'default');
  };

  useLayoutEffect(() => {
    const element = scroller.current;
    if (following && element !== null) element.scrollTop = element.scrollHeight;
  }, [contentVersion, following]);

  const empty = displayMessages.length === 0 && task === null;
  return (
    <div
      className="conversation-scroller"
      ref={scroller}
      onScroll={(event) => {
        const element = event.currentTarget;
        setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight < 72);
      }}
    >
      {empty ? (
        <section className="conversation-empty">
          <div className="empty-orbit" aria-hidden="true">
            <BrandMark size={44} />
          </div>
          <h1>{t('emptyTitle')}</h1>
          <p>{t('emptyBody')}</p>
          <div className="suggestion-grid">
            <button type="button" onClick={() => onSuggestion(t('suggestionSummarize'))}>
              <FileText size={15} strokeWidth={1.75} /> {t('suggestionSummarize')}
            </button>
            <button type="button" onClick={() => onSuggestion(t('suggestionForm'))}>
              <ListChecks size={15} strokeWidth={1.75} /> {t('suggestionForm')}
            </button>
            <button type="button" onClick={() => onSuggestion(t('suggestionCompare'))}>
              <Search size={15} strokeWidth={1.75} /> {t('suggestionCompare')}
            </button>
          </div>
        </section>
      ) : (
        <div className="message-list">
          {displayMessages.map((message) => {
            if (message.role === 'assistant' && !visibleAssistantMessageIds.has(message.id)) {
              return null;
            }
            const messageTask =
              taskHostMessageIds.get(message.taskId) === message.id
                ? (tasksById.get(message.taskId) ?? null)
                : null;
            const messageRun =
              message.runId === undefined
                ? null
                : (runsById.get(taskRunKey(message.taskId, message.runId)) ?? null);
            return (
              <MessageItem
                key={message.role === 'assistant' ? answerKey(message) : message.id}
                message={message}
                segments={
                  message.role === 'assistant' ? answerSegments.get(answerKey(message)) : undefined
                }
                task={messageTask}
                run={messageRun}
                taskInteractive={messageTask?.id === task?.id}
                attachments={attachments}
                t={t}
                onOpenImagePreview={onOpenImagePreview}
                onOpenSourcePage={onOpenSourcePage}
                onLoadTaskDetails={onLoadTaskDetails}
                onPause={onPause}
                onResume={onResume}
                onRetry={onRetry}
                onCancel={onCancel}
                onClearTaskContext={onClearTaskContext}
                onReply={onReply}
                replyActive={replyTargetId !== null && replyTargetId === message.id}
              />
            );
          })}
          {task === null || attachedTaskIds.has(task.id) ? null : (
            <TaskProgressCard
              task={task}
              attachments={attachments}
              t={t}
              onOpenImagePreview={onOpenImagePreview}
              onLoadTaskDetails={onLoadTaskDetails}
              onPause={onPause}
              onResume={onResume}
              onRetry={onRetry}
              onCancel={onCancel}
            />
          )}
        </div>
      )}
      {following ? null : (
        <button
          type="button"
          className="jump-latest"
          onClick={() => {
            const element = scroller.current;
            if (element !== null) element.scrollTop = element.scrollHeight;
            setFollowing(true);
          }}
        >
          <ArrowDown size={14} />
        </button>
      )}
    </div>
  );
});

/** Looks up an attempt; visible answer identity is derived separately from its question. */
function messageRunKey(message: PanelMessage): string {
  return taskRunKey(message.taskId, message.runId ?? 'default');
}

function taskRunKey(taskId: string, runId: string): string {
  return `${taskId}\u0000${runId}`;
}

/** Gives a running or failed attempt a stable answer card before any text arrives. */
function messagesWithRunReplies(
  messages: readonly PanelMessage[],
  tasks: readonly PanelTask[],
): readonly PanelMessage[] {
  const assistantRuns = new Set(
    messages.flatMap((message) =>
      message.role === 'assistant' &&
      message.runId !== undefined &&
      (message.status !== 'interrupted' || message.text || message.attachmentIds.length)
        ? [taskRunKey(message.taskId, message.runId)]
        : [],
    ),
  );
  const taskPosition = new Map(tasks.map((task, index) => [task.id, index]));
  const runPosition = new Map(
    tasks.flatMap((task) =>
      task.runs.map((run) => [taskRunKey(task.id, run.id), run.attempt] as const),
    ),
  );
  const derived = tasks.flatMap((task) =>
    task.runs.flatMap((run): PanelMessage[] => {
      const running = run.status === 'queued' || run.status === 'planning';
      const waiting = run.status === 'paused' || run.status === 'waiting_for_auth';
      if (
        (!running && !waiting && run.status !== 'failed' && run.status !== 'cancelled') ||
        assistantRuns.has(taskRunKey(task.id, run.id))
      ) {
        return [];
      }
      const at = run.endedAt ?? run.startedAt;
      return [
        {
          id: `run-reply:${run.id}`,
          taskId: task.id,
          runId: run.id,
          role: 'assistant',
          status: running
            ? 'streaming'
            : waiting
              ? 'complete'
              : run.status === 'failed'
                ? 'error'
                : 'interrupted',
          text: '',
          attachmentIds: [],
          createdAt: at,
          updatedAt: at,
        },
      ];
    }),
  );
  if (derived.length === 0) return messages;

  return [...messages, ...derived].sort((left, right) => {
    const timeOrder = left.createdAt - right.createdAt;
    if (timeOrder !== 0) return timeOrder;
    const taskOrder =
      (taskPosition.get(left.taskId) ?? Number.MAX_SAFE_INTEGER) -
      (taskPosition.get(right.taskId) ?? Number.MAX_SAFE_INTEGER);
    if (taskOrder !== 0) return taskOrder;
    return (
      (runPosition.get(messageRunKey(left)) ?? Number.MAX_SAFE_INTEGER) -
      (runPosition.get(messageRunKey(right)) ?? Number.MAX_SAFE_INTEGER)
    );
  });
}

/** Tracks only visible content changes so identity-only polling cannot disturb scrolling. */
function conversationContentVersion(
  messages: readonly PanelMessage[],
  tasks: readonly PanelTask[],
  activeTask: PanelTask | null,
): string {
  const latestMessage = messages.at(-1);
  const messageVersion =
    latestMessage === undefined
      ? 'empty'
      : [
          messages.length,
          latestMessage.id,
          latestMessage.updatedAt,
          latestMessage.status,
          latestMessage.phase,
          latestMessage.text.length,
          latestMessage.attachmentIds.length,
        ].join(':');
  const taskVersion = tasks
    .map((item) =>
      [
        item.id,
        item.sequence,
        item.status,
        item.runs.map((run) => `${run.id}:${run.status}`).join(','),
        item.detailLevel,
        item.toolResults.length,
        item.supplements.length,
      ].join(':'),
    )
    .join('|');
  const activeVersion =
    activeTask === null
      ? 'none'
      : `${activeTask.id}:${String(activeTask.sequence)}:${activeTask.status}`;
  return `${messageVersion}#${taskVersion}#${activeVersion}`;
}

/** Prevents an invisible interrupted placeholder from swallowing its task's fallback card. */
function canHostTaskDetails(
  message: PanelMessage,
  task: PanelTask | null,
  run: PanelTaskRun | null,
): boolean {
  return (
    message.role === 'assistant' &&
    !(
      message.status === 'interrupted' &&
      message.text.length === 0 &&
      message.attachmentIds.length === 0 &&
      task?.status !== 'cancelled' &&
      run?.status !== 'cancelled' &&
      task?.status !== 'failed' &&
      run?.status !== 'failed'
    )
  );
}
