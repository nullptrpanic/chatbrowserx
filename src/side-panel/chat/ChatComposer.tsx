import { ArrowUp, Camera, ChevronDown, ImagePlus, Languages, Square, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { ImagePolicyErrorCode } from '../../attachments/attachment-policy';
import type { Translator } from '../../shared/i18n/i18n';
import type { MessageKey } from '../../shared/i18n/messages.zh-CN';
import type { PanelMessage } from '../../shared/protocol/panel-types';
import type { PanelClient } from '../state/panel-client';
import { ImageAttachmentStrip } from './ImageAttachmentStrip';
import { useImageDraft, type AttachmentDraftClient } from './use-image-draft';

export interface ChatComposerHandle {
  setText(value: string): void;
}

export interface ChatComposerProps {
  readonly client: PanelClient;
  readonly attachments: AttachmentDraftClient;
  readonly text?: string;
  readonly initialText?: string;
  readonly running: boolean;
  readonly taskLocked: boolean;
  readonly hasToken: boolean;
  readonly regionTranslationActive?: boolean;
  readonly t: Translator;
  readonly onTextChange?: (value: string) => void;
  readonly composerRef?: RefObject<ChatComposerHandle | null>;
  readonly replyTarget?: PanelMessage | null;
  readonly onCancelReply?: () => void;
  readonly onDraftSent?: () => void;
  readonly onOpenSettings: () => void;
}

function resizeComposerInput(element: HTMLTextAreaElement): void {
  element.style.height = 'auto';
  element.style.height = `${String(Math.min(element.scrollHeight, 220))}px`;
}

/** Maps only public screenshot reasons to localized guidance, never raw browser errors. */
function screenshotErrorMessage(cause: unknown): MessageKey {
  switch (cause instanceof Error ? cause.message : '') {
    case 'TAB_NOT_VISIBLE':
      return 'screenshotTabChanged';
    case 'PAGE_ACCESS_UNAVAILABLE':
      return 'screenshotPageAccess';
    case 'SELECTION_FAILED':
      return 'screenshotSelectionError';
    case 'IMAGE_PROCESSING_FAILED':
      return 'screenshotProcessingError';
    default:
      return 'screenshotError';
  }
}

/** Maps image policy error codes to specific localized user guidance. */
function attachmentErrorMessage(
  code: ImagePolicyErrorCode | 'ATTACHMENT_FAILED' | null,
): MessageKey {
  switch (code) {
    case 'EMPTY_IMAGE':
      return 'attachmentEmptyImage';
    case 'UNSUPPORTED_TYPE':
      return 'attachmentUnsupportedType';
    case 'IMAGE_TOO_LARGE':
      return 'attachmentImageTooLarge';
    case 'TOO_MANY_IMAGES':
      return 'attachmentTooManyImages';
    case 'BATCH_TOO_LARGE':
      return 'attachmentBatchTooLarge';
    default:
      return 'attachmentError';
  }
}

/** Renders the image/screenshot-aware task composer with send and stop consistency. */
export function ChatComposer({
  client,
  attachments,
  text: controlledText,
  initialText = '',
  running,
  taskLocked,
  hasToken,
  regionTranslationActive = false,
  t,
  onTextChange,
  composerRef,
  replyTarget = null,
  onCancelReply = noop,
  onDraftSent,
  onOpenSettings,
}: ChatComposerProps) {
  const isControlled = controlledText !== undefined;
  const [uncontrolledText, setUncontrolledText] = useState(initialText);
  const text = isControlled ? controlledText : uncontrolledText;
  const draftRevisionRef = useRef(0);
  const updateText = useCallback(
    (value: string): void => {
      draftRevisionRef.current += 1;
      if (!isControlled) setUncontrolledText(value);
      onTextChange?.(value);
    },
    [isControlled, onTextChange],
  );
  useImperativeHandle(
    composerRef,
    () => ({
      setText(value: string) {
        updateText(value);
        textInput.current?.focus();
      },
    }),
    [updateText],
  );
  const draft = useImageDraft({ client: attachments });
  const fileInput = useRef<HTMLInputElement>(null);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const screenshotControlRef = useRef<HTMLDivElement>(null);
  const submittingRef = useRef(false);
  const [screenshotMenu, setScreenshotMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const canSend = text.trim().length > 0 || draft.items.length > 0 || draft.importing;
  const inputLocked = taskLocked && !running;

  useEffect(() => {
    if (!screenshotMenu) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setScreenshotMenu(false);
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (target instanceof Node && !screenshotControlRef.current?.contains(target)) {
        setScreenshotMenu(false);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [screenshotMenu]);

  useLayoutEffect(() => {
    const element = textInput.current;
    if (element !== null) resizeComposerInput(element);
  }, [text]);

  useLayoutEffect(() => {
    if (replyTarget !== null) textInput.current?.focus();
  }, [replyTarget]);

  /** Sends the current draft only after authentication and preserves it after any failure. */
  async function submit(): Promise<void> {
    if (!canSend || busy || submittingRef.current || inputLocked) return;
    if (!hasToken) {
      onOpenSettings();
      return;
    }
    const sentRevision = draftRevisionRef.current;
    const sentText = text;
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const pending = await draft.waitForPending();
      if (!pending.ok) return;
      const sentAttachmentIds = pending.attachmentIds;
      if (sentText.trim().length === 0 && sentAttachmentIds.length === 0) return;
      if (running) {
        await client.supplement(sentText, sentAttachmentIds);
      } else {
        await client.submit(
          sentText,
          sentAttachmentIds,
          replyTarget === null
            ? undefined
            : { messageId: replyTarget.id, taskId: replyTarget.taskId },
        );
      }
      if (!isControlled && draftRevisionRef.current === sentRevision) {
        setUncontrolledText('');
      }
      if (onDraftSent !== undefined) {
        onDraftSent();
      } else {
        onTextChange?.('');
        if (!running) onCancelReply();
      }
      draft.consume(...sentAttachmentIds);
    } catch (cause) {
      setError(
        !running && cause instanceof Error && cause.message === 'TASK_ALREADY_RUNNING'
          ? 'taskAlreadyRunning'
          : running
            ? 'supplementError'
            : 'sendError',
      );
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  /** Captures one user-selected screenshot mode and appends its persisted Blob reference. */
  async function capture(mode: 'viewport' | 'region'): Promise<void> {
    setScreenshotMenu(false);
    setBusy(true);
    setError(null);
    try {
      const id = await client.captureScreenshot(mode);
      if (id !== null) await draft.addExisting(id);
    } catch (cause) {
      setError(screenshotErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="composer" aria-label={t('taskComposer')}>
      <div
        className={`composer-input-surface${inputLocked ? ' composer-input-surface-disabled' : ''}`}
      >
        {replyTarget === null ? null : (
          <div className="composer-reply-reference">
            <div>
              <span>
                {t('replyingTo', {
                  author: replyTarget.role === 'user' ? t('userMessage') : t('assistantMessage'),
                })}
              </span>
              <p>
                {replyTarget.text.length > 0
                  ? replyTarget.text
                  : t('replyImageCount', {
                      count: replyTarget.attachmentIds.length,
                    })}
              </p>
            </div>
            <button
              type="button"
              aria-label={t('cancelReply')}
              title={t('cancelReply')}
              onClick={onCancelReply}
            >
              <X size={14} />
            </button>
          </div>
        )}
        <ImageAttachmentStrip
          items={draft.items}
          onRemove={draft.remove}
          onOpenImagePreview={(attachmentId) => client.openImagePreview(attachmentId)}
          t={t}
        />
        <textarea
          ref={textInput}
          value={text}
          rows={1}
          maxLength={20_000}
          placeholder={t('composerPlaceholder')}
          aria-label={t('composerPlaceholder')}
          disabled={inputLocked}
          onChange={(event) => updateText(event.target.value)}
          onPaste={draft.handlePaste}
          onInput={(event) => resizeComposerInput(event.currentTarget)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !inputLocked) {
              event.preventDefault();
              void submit();
            }
            if (event.key === 'Backspace' && text.length === 0 && draft.items.length > 0) {
              const last = draft.items.at(-1);
              if (last !== undefined) draft.remove(last.id);
            }
          }}
        />
        <div className="composer-toolbar">
          <input
            ref={fileInput}
            className="visually-hidden"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            aria-label={t('addImage')}
            disabled={busy || inputLocked}
            onChange={(event) => {
              const files = [...(event.currentTarget.files ?? [])];
              event.currentTarget.value = '';
              void draft.addFiles(files, 'file');
            }}
          />
          <div className="composer-tools">
            <button
              type="button"
              className="composer-tool"
              disabled={busy || inputLocked}
              aria-label={t('image')}
              title={t('addImage')}
              onClick={() => fileInput.current?.click()}
            >
              <ImagePlus size={16} strokeWidth={1.75} />
              <span className="composer-tool-label">{t('image')}</span>
            </button>
            <div className="screenshot-control" ref={screenshotControlRef}>
              <button
                type="button"
                className="composer-tool"
                disabled={busy || inputLocked}
                aria-label={t('screenshot')}
                title={t('screenshot')}
                aria-expanded={screenshotMenu}
                onClick={() => setScreenshotMenu((value) => !value)}
              >
                <Camera size={16} strokeWidth={1.75} />
                <span className="composer-tool-label">{t('screenshot')}</span>
                <ChevronDown size={13} strokeWidth={1.75} />
              </button>
              {screenshotMenu && !inputLocked ? (
                <div className="screenshot-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => void capture('region')}>
                    {t('regionScreenshot')}
                  </button>
                  <button type="button" role="menuitem" onClick={() => void capture('viewport')}>
                    {t('viewportScreenshot')}
                  </button>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="composer-tool"
              disabled={busy}
              aria-pressed={regionTranslationActive}
              aria-label={t(
                regionTranslationActive ? 'stopRegionTranslation' : 'regionTranslation',
              )}
              title={t(regionTranslationActive ? 'stopRegionTranslation' : 'regionTranslation')}
              onClick={() => {
                if (!hasToken && !regionTranslationActive) {
                  onOpenSettings();
                  return;
                }
                setBusy(true);
                setError(null);
                void client
                  .toggleRegionTranslation()
                  .catch((error: unknown) =>
                    setError(
                      error instanceof Error && error.message === 'INVALID_MESSAGE'
                        ? 'translationReloadRequired'
                        : 'translationError',
                    ),
                  )
                  .finally(() => setBusy(false));
              }}
            >
              <Languages size={16} strokeWidth={1.75} />
              <span className="composer-tool-label">{t('regionTranslation')}</span>
            </button>
          </div>
          <div className="composer-actions">
            {running ? (
              <button
                type="button"
                className="composer-stop-action"
                disabled={busy}
                onClick={() => void client.cancelTask()}
              >
                <Square size={11} fill="currentColor" /> {t('stop')}
              </button>
            ) : null}
            <button
              type="button"
              className="primary-action"
              disabled={!canSend || busy || inputLocked}
              onClick={() => void submit()}
            >
              <ArrowUp size={15} strokeWidth={2} />
              {busy ? t(running ? 'supplementing' : 'sending') : t(running ? 'supplement' : 'send')}
            </button>
          </div>
        </div>
      </div>
      {draft.error === null && error === null ? null : (
        <p className="composer-error" role="alert">
          {t(error ?? attachmentErrorMessage(draft.error))}
        </p>
      )}
    </section>
  );
}

function noop(): void {}
