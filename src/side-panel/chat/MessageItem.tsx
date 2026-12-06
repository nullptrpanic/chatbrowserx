import { Check, Copy, Eraser, ExternalLink, Globe2, Quote } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import type { Translator } from '../../shared/i18n/i18n';
import type {
  PanelMessage,
  PanelMessageSourcePage,
  PanelTask,
  PanelTaskRun,
} from '../../shared/protocol/panel-types';
import { TaskProgressCard, TaskRunStatusCard } from '../tasks/TaskProgressCard';
import type { AttachmentDraftClient } from './use-image-draft';
import { copyMessageToClipboard } from './copy-message';
import { MessageImages } from './MessageImages';
import { RestrictedMarkdown } from './RestrictedMarkdown';

const messageTimeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

export interface MessageItemProps {
  readonly message: PanelMessage;
  readonly segments?: readonly PanelMessage[] | undefined;
  readonly attachments: AttachmentDraftClient;
  readonly t: Translator;
  readonly task?: PanelTask | null;
  readonly run?: PanelTaskRun | null;
  readonly taskInteractive?: boolean;
  readonly onOpenImagePreview?: ((attachmentId: string) => Promise<boolean>) | undefined;
  readonly onOpenSourcePage?: ((source: PanelMessageSourcePage) => Promise<void>) | undefined;
  readonly onLoadTaskDetails?: ((taskId: string) => Promise<void>) | undefined;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onRetry?: () => void;
  readonly onCancel?: () => void;
  readonly onClearTaskContext?: ((taskId: string) => Promise<void>) | undefined;
  readonly onReply?: ((message: PanelMessage) => void) | undefined;
  readonly replyActive?: boolean;
}

/** Renders one user, assistant, or system message with safe content and image references. */
export const MessageItem = memo(function MessageItem({
  message,
  segments,
  attachments,
  t,
  task = null,
  run = null,
  taskInteractive = false,
  onOpenImagePreview,
  onOpenSourcePage,
  onLoadTaskDetails,
  onPause = noop,
  onResume = noop,
  onRetry = noop,
  onCancel = noop,
  onClearTaskContext,
  onReply,
  replyActive = false,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);
  const [confirmingContextClear, setConfirmingContextClear] = useState(false);
  const [clearingContext, setClearingContext] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const contextConfirmRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!confirmingContextClear || clearingContext) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setConfirmingContextClear(false);
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (target instanceof Node && !contextConfirmRef.current?.contains(target)) {
        setConfirmingContextClear(false);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [clearingContext, confirmingContextClear]);
  const displayedAt =
    message.role === 'assistant' ? (run?.startedAt ?? message.createdAt) : message.createdAt;
  const sourcePage = message.role === 'user' ? message.sourcePage : undefined;
  const cancelledRun = task?.status === 'cancelled' || run?.status === 'cancelled';
  const failedRun = task?.status === 'failed' || run?.status === 'failed';
  const displayedText =
    message.text.length > 0
      ? message.text
      : message.role === 'assistant' && (message.status === 'error' || failedRun)
        ? t('failedResponse')
        : message.role === 'assistant' && message.status === 'interrupted' && cancelledRun
          ? t('cancelledResponse')
          : '';
  const runStatus = run?.status ?? task?.status;
  const finalOnly =
    message.role === 'assistant' && (message.phase === 'final_answer' || runStatus === 'completed');
  const generating =
    message.role === 'assistant' &&
    (runStatus === 'queued' ||
      runStatus === 'planning' ||
      (runStatus === undefined && message.status === 'streaming'));
  const quotedIds = new Set<string>();
  const answers = (finalOnly ? [message] : (segments ?? [message])).map((answer) => {
    const supplements = (finalOnly ? [] : (answer.replySegment?.supplements ?? [])).filter(
      ({ id }) => !quotedIds.has(id),
    );
    for (const { id } of supplements) quotedIds.add(id);
    return { answer, supplements };
  });
  const trailingSupplements =
    message.role === 'assistant' && !finalOnly
      ? (
          task?.liveSupplements ??
          task?.supplements.filter(
            (s) => s.runId === undefined || run === null || s.runId === run.id,
          ) ??
          []
        ).filter(({ id }) => !quotedIds.has(id))
      : [];
  const copyText = answers
    .map(({ answer, supplements }) =>
      [
        ...supplements.map((s) =>
          s.text
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        ),
        answer.id === message.id ? displayedText : answer.text,
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
    .join('\n\n');
  const answerAttachmentIds = [
    ...new Set(
      answers.flatMap(({ answer, supplements }) => [
        ...answer.attachmentIds,
        ...supplements.flatMap((s) => s.attachmentIds),
      ]),
    ),
  ];
  const canClearTaskContext =
    message.role === 'assistant' && taskInteractive && task?.status === 'cancelled';
  const canReply =
    (message.role === 'assistant' || message.role === 'user') &&
    message.status !== 'streaming' &&
    (message.text.length > 0 || message.attachmentIds.length > 0) &&
    onReply !== undefined;
  if (
    message.role === 'assistant' &&
    message.status === 'interrupted' &&
    message.text.length === 0 &&
    message.attachmentIds.length === 0 &&
    !cancelledRun &&
    !failedRun
  ) {
    return null;
  }
  return (
    <article
      className={`message-item message-${message.role} is-${message.status} ${task === null ? '' : 'has-task-details'} ${sourcePage === undefined ? '' : 'has-source-page'}`}
    >
      <div className="message-bubble">
        <header className="message-meta">
          <span>{message.role === 'user' ? t('userMessage') : t('assistantMessage')}</span>
          {sourcePage === undefined ? null : (
            <button
              type="button"
              className="message-source-page"
              aria-label={t('openSourcePage', { title: sourcePage.title })}
              title={`${sourcePage.title}\n${sourcePage.url}`}
              onClick={() => void onOpenSourcePage?.(sourcePage).catch(noop)}
            >
              <span className="message-source-icon" aria-hidden="true">
                {sourcePage.favIconUrl === null || faviconFailed ? (
                  <Globe2 size={12} />
                ) : (
                  <img src={sourcePage.favIconUrl} alt="" onError={() => setFaviconFailed(true)} />
                )}
              </span>
              <span className="message-source-title">{sourcePage.title}</span>
              <ExternalLink className="message-source-external" size={11} aria-hidden="true" />
            </button>
          )}
          <time dateTime={new Date(displayedAt).toISOString()}>
            {messageTimeFormat.format(displayedAt)}
          </time>
        </header>
        {message.replyTo === undefined ? null : (
          <div className="message-reply-reference">
            <span>
              {message.replyTo.role === 'user' ? t('userMessage') : t('assistantMessage')}
            </span>
            <p>
              {message.replyTo.excerpt.length > 0
                ? message.replyTo.excerpt
                : t('replyImageCount', {
                    count: message.replyTo.attachmentCount,
                  })}
            </p>
            {message.replyTo.excerpt.length > 0 && message.replyTo.attachmentCount > 0 ? (
              <small>
                {t('replyImageCount', {
                  count: message.replyTo.attachmentCount,
                })}
              </small>
            ) : null}
          </div>
        )}
        {answers.map(({ answer, supplements }) => (
          <div className="message-answer-segment" key={answer.id}>
            {supplements.map((supplement) => (
              <blockquote className="message-supplement-quote" key={supplement.id}>
                <p>{supplement.text}</p>
                <MessageImages
                  attachmentIds={supplement.attachmentIds}
                  client={attachments}
                  t={t}
                  onOpenImagePreview={onOpenImagePreview}
                />
              </blockquote>
            ))}
            <MessageImages
              attachmentIds={answer.attachmentIds}
              client={attachments}
              t={t}
              onOpenImagePreview={onOpenImagePreview}
            />
            <RestrictedMarkdown text={answer.id === message.id ? displayedText : answer.text} />
          </div>
        ))}
        {trailingSupplements.map((supplement) => (
          <blockquote className="message-supplement-quote" key={supplement.id}>
            <p>{supplement.text}</p>
            <MessageImages
              attachmentIds={supplement.attachmentIds}
              client={attachments}
              t={t}
              onOpenImagePreview={onOpenImagePreview}
            />
          </blockquote>
        ))}
        {generating && task === null ? (
          <span className="streaming-label" role="status">
            <span className="typing-dots" aria-hidden="true">
              <i /> <i /> <i />
            </span>
            {t('streaming')}
          </span>
        ) : null}
        {message.status === 'interrupted' && task === null && run === null ? (
          <p className="interrupted-label">{t('interrupted')}</p>
        ) : null}
        {copyText.length > 0 ||
        answerAttachmentIds.length > 0 ||
        canClearTaskContext ||
        canReply ? (
          <div className="message-actions">
            <button
              type="button"
              onClick={() => {
                void copyMessageToClipboard({
                  text: copyText,
                  attachmentIds: answerAttachmentIds,
                  client: attachments,
                })
                  .then(() => {
                    if (!mountedRef.current) return;
                    setCopied(true);
                    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                    copyTimerRef.current = setTimeout(() => {
                      copyTimerRef.current = null;
                      setCopied(false);
                    }, 1_500);
                  })
                  .catch(noop);
              }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? t('copied') : t('copy')}
            </button>
            {canReply ? (
              <button type="button" aria-pressed={replyActive} onClick={() => onReply(message)}>
                <Quote size={13} />
                {t('reply')}
              </button>
            ) : null}
            {canClearTaskContext ? (
              <button
                type="button"
                disabled={task.contextCleared === true || clearingContext}
                onClick={() => setConfirmingContextClear(true)}
              >
                <Eraser size={13} />
                {task.contextCleared === true ? t('taskContextCleared') : t('clearTaskContext')}
              </button>
            ) : null}
          </div>
        ) : null}
        {canClearTaskContext && task.contextCleared !== true && confirmingContextClear ? (
          <div className="task-context-clear-confirmation" role="group" ref={contextConfirmRef}>
            <p>{t('clearTaskContextDescription')}</p>
            <div>
              <button
                type="button"
                className="danger-button"
                disabled={clearingContext}
                onClick={() => {
                  setClearingContext(true);
                  void onClearTaskContext?.(task.id)
                    .then(() => setConfirmingContextClear(false))
                    .catch(noop)
                    .finally(() => setClearingContext(false));
                }}
              >
                {t('confirmClearTaskContext')}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={clearingContext}
                onClick={() => setConfirmingContextClear(false)}
              >
                {t('cancelClearTaskContext')}
              </button>
            </div>
          </div>
        ) : null}
        {task !== null ? (
          <TaskProgressCard
            task={task}
            attachments={attachments}
            t={t}
            embedded
            interactive={taskInteractive}
            onOpenImagePreview={onOpenImagePreview}
            onLoadTaskDetails={onLoadTaskDetails}
            onPause={onPause}
            onResume={onResume}
            onRetry={onRetry}
            onCancel={onCancel}
          />
        ) : run === null || message.role !== 'assistant' ? null : (
          <TaskRunStatusCard run={run} t={t} />
        )}
      </div>
    </article>
  );
});

function noop(): void {}
