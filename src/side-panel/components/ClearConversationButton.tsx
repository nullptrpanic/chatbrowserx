import { Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Translator } from '../../shared/i18n/i18n';
import { IconButton } from './IconButton';

export interface ClearConversationButtonProps {
  readonly t: Translator;
  readonly conversationId?: string | null | undefined;
  readonly conversationRevision?: number | undefined;
  readonly onClear: (conversationId?: string) => Promise<void>;
}

/** Provides a compact destructive action with an anchored, reversible confirmation step. */
export function ClearConversationButton({
  t,
  conversationId = null,
  conversationRevision,
  onClear,
}: ClearConversationButtonProps) {
  const [confirmTarget, setConfirmTarget] = useState<{
    readonly conversationId: string | null;
    readonly revision: number | undefined;
  } | null>(null);
  const [clearing, setClearing] = useState(false);
  const [failed, setFailed] = useState(false);
  const controlRef = useRef<HTMLDivElement>(null);

  const open =
    confirmTarget !== null &&
    confirmTarget.conversationId === conversationId &&
    confirmTarget.revision === conversationRevision;

  useEffect(() => {
    setConfirmTarget((current) => {
      if (current === null) return null;
      if (current.conversationId === conversationId && current.revision === conversationRevision) {
        return current;
      }
      return null;
    });
    setFailed(false);
  }, [conversationId, conversationRevision]);

  useEffect(() => {
    if (!open || clearing) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setConfirmTarget(null);
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (target instanceof Node && !controlRef.current?.contains(target)) {
        setConfirmTarget(null);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [clearing, open]);

  return (
    <div className="clear-conversation-control" ref={controlRef}>
      <IconButton
        className="clear-conversation-trigger"
        label={t('clearConversation')}
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={clearing}
        onClick={() => {
          setFailed(false);
          setConfirmTarget((current) =>
            current !== null &&
            current.conversationId === conversationId &&
            current.revision === conversationRevision
              ? null
              : { conversationId, revision: conversationRevision },
          );
        }}
      >
        <Trash2 size={16} strokeWidth={1.75} />
      </IconButton>
      {open ? (
        <section
          className="clear-conversation-popover"
          role="dialog"
          aria-modal="false"
          aria-label={t('clearConversationQuestion')}
        >
          <strong>{t('clearConversationQuestion')}</strong>
          <p>{t('clearConversationWarning')}</p>
          {failed ? (
            <p className="clear-conversation-error" role="alert">
              {t('clearConversationFailed')}
            </p>
          ) : null}
          <div className="clear-conversation-actions">
            <button type="button" disabled={clearing} onClick={() => setConfirmTarget(null)}>
              {t('cancelAction')}
            </button>
            <button
              type="button"
              className="danger-button"
              disabled={clearing}
              onClick={() => {
                const targetId = confirmTarget.conversationId;
                setClearing(true);
                setFailed(false);
                void onClear(targetId ?? undefined)
                  .then(() => setConfirmTarget(null))
                  .catch(() => setFailed(true))
                  .finally(() => setClearing(false));
              }}
            >
              {t('confirmClearConversation')}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
