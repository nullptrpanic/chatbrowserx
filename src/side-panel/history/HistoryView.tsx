import { LoaderCircle, MessageSquareText, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Translator } from '../../shared/i18n/i18n';
import type { PanelConversationSummary } from '../../shared/protocol/panel-types';
import { taskStatusLabel } from '../tasks/TaskStatusLabel';

const runningTaskStatuses: ReadonlySet<PanelConversationSummary['taskStatus']> = new Set([
  'queued',
  'planning',
]);

const historyDateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export interface HistoryViewProps {
  readonly conversations: readonly PanelConversationSummary[];
  readonly activeId: string | null;
  readonly conversationRevision?: number | undefined;
  readonly t: Translator;
  readonly onSelect: (id: string) => void;
  readonly onNew: () => void;
  readonly onClear: (conversationId: string) => Promise<void>;
  readonly onDelete: (id: string) => Promise<void>;
}

/** Renders browser-wide conversation history as a replacement view rather than a permanent column. */
export function HistoryView({
  conversations,
  activeId,
  conversationRevision,
  t,
  onSelect,
  onNew,
  onClear,
  onDelete,
}: HistoryViewProps) {
  const [confirmClearTarget, setConfirmClearTarget] = useState<{
    readonly conversationId: string;
    readonly revision: number | undefined;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const activeDeleteConfirmRef = useRef<HTMLDivElement>(null);
  const clearConfirmRef = useRef<HTMLDivElement>(null);

  const confirmClear =
    activeId !== null &&
    confirmClearTarget !== null &&
    confirmClearTarget.conversationId === activeId &&
    confirmClearTarget.revision === conversationRevision;

  useEffect(() => {
    setConfirmClearTarget((current) => {
      if (current === null) return null;
      if (current.conversationId === activeId && current.revision === conversationRevision) {
        return current;
      }
      return null;
    });
  }, [activeId, conversationRevision]);

  useEffect(() => {
    if ((confirmDeleteId === null && !confirmClear) || deletingId !== null || clearing) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        setConfirmDeleteId(null);
        setConfirmClearTarget(null);
      }
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (confirmDeleteId !== null && !activeDeleteConfirmRef.current?.contains(target)) {
        setConfirmDeleteId(null);
      }
      if (confirmClear && !clearConfirmRef.current?.contains(target)) {
        setConfirmClearTarget(null);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [clearing, confirmClear, confirmDeleteId, deletingId]);

  return (
    <section className="history-view" aria-labelledby="history-title">
      <div className="view-heading">
        <div>
          <span className="eyebrow">{t('allTabs')}</span>
          <h1 id="history-title">{t('historyTitle')}</h1>
        </div>
        <button type="button" className="secondary-button" onClick={onNew}>
          <Plus size={15} strokeWidth={1.75} /> {t('newTask')}
        </button>
      </div>
      {conversations.length === 0 ? (
        <div className="view-empty">
          <MessageSquareText size={24} strokeWidth={1.6} />
          <p>{t('historyEmpty')}</p>
        </div>
      ) : (
        <div className="history-list">
          {conversations.map((conversation) => {
            const confirming = confirmDeleteId === conversation.id;
            const deleting = deletingId === conversation.id;
            return (
              <div className="history-row" key={conversation.id}>
                <button
                  type="button"
                  className={`history-item ${conversation.id === activeId ? 'is-active' : ''}`}
                  onClick={() => onSelect(conversation.id)}
                >
                  <span className="history-item-title-row">
                    <span className="history-item-title">{conversation.title}</span>
                    {runningTaskStatuses.has(conversation.taskStatus) &&
                    conversation.taskStatus !== null ? (
                      <span
                        className="history-running-indicator"
                        title={taskStatusLabel(conversation.taskStatus, t)}
                      >
                        <LoaderCircle size={13} aria-hidden="true" />
                      </span>
                    ) : null}
                  </span>
                  <span className="history-item-meta">
                    {historyDateFormat.format(conversation.updatedAt)}
                    {conversation.taskStatus === null
                      ? ''
                      : ` · ${taskStatusLabel(conversation.taskStatus, t)}`}
                  </span>
                </button>
                <div
                  className="history-row-actions"
                  ref={confirming ? activeDeleteConfirmRef : undefined}
                >
                  {confirming ? (
                    <button
                      type="button"
                      className="history-cancel-confirm"
                      disabled={deleting || clearing}
                      aria-label={t('cancelAction')}
                      title={t('cancelAction')}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      <X size={13} strokeWidth={1.75} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`history-delete ${confirming ? 'is-confirming' : ''}`}
                    disabled={deleting || clearing}
                    aria-label={t(confirming ? 'deleteConfirmTitle' : 'deleteConversationTitle', {
                      title: conversation.title,
                    })}
                    title={t(confirming ? 'deleteConfirm' : 'deleteConversation')}
                    onClick={() => {
                      if (deleting) return;
                      if (!confirming) {
                        setActionFailed(false);
                        setConfirmClearTarget(null);
                        setConfirmDeleteId(conversation.id);
                        return;
                      }
                      setDeletingId(conversation.id);
                      setActionFailed(false);
                      void onDelete(conversation.id)
                        .then(() => setConfirmDeleteId(null))
                        .catch(() => setActionFailed(true))
                        .finally(() =>
                          setDeletingId((current) =>
                            current === conversation.id ? null : current,
                          ),
                        );
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {actionFailed ? (
        <p className="history-action-error" role="alert">
          {t('historyActionFailed')}
        </p>
      ) : null}
      {activeId === null ? null : (
        <div className="history-clear-group" ref={clearConfirmRef}>
          <button
            type="button"
            className={`clear-conversation-button ${confirmClear ? 'is-confirming' : ''}`}
            disabled={clearing || deletingId !== null}
            onClick={() => {
              if (clearing) return;
              if (!confirmClear || confirmClearTarget === null) {
                setActionFailed(false);
                setConfirmDeleteId(null);
                setConfirmClearTarget({
                  conversationId: activeId,
                  revision: conversationRevision,
                });
                return;
              }
              const targetId = confirmClearTarget.conversationId;
              setClearing(true);
              setActionFailed(false);
              void onClear(targetId)
                .then(() => setConfirmClearTarget(null))
                .catch(() => setActionFailed(true))
                .finally(() => setClearing(false));
            }}
          >
            <Trash2 size={14} strokeWidth={1.75} />{' '}
            {confirmClear ? t('clearConfirm') : t('clearConversation')}
          </button>
          {confirmClear ? (
            <button
              type="button"
              className="secondary-button"
              disabled={clearing || deletingId !== null}
              onClick={() => setConfirmClearTarget(null)}
            >
              {t('cancelAction')}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
