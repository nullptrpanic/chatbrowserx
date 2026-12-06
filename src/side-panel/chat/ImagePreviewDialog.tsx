import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Translator } from '../../shared/i18n/i18n';

export interface ImagePreviewDialogProps {
  readonly open: boolean;
  readonly src: string;
  readonly alt: string;
  readonly onClose: () => void;
  readonly t: Translator;
}

/** Renders an accessible modal image preview and restores focus to its invoking control. */
export function ImagePreviewDialog({ open, src, alt, onClose, t }: ImagePreviewDialogProps) {
  const [zoomed, setZoomed] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    setZoomed(false);
  }, [open, src]);

  useEffect(() => {
    if (!open) return;
    invokerRef.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    /** Closes the modal through the standard Escape keyboard gesture. */
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') onCloseRef.current();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      invokerRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="image-preview-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="image-preview-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('imagePreviewDialog')}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="image-preview-toolbar">
          <button
            type="button"
            className="image-preview-close"
            aria-pressed={zoomed}
            onClick={() => setZoomed((current) => !current)}
          >
            {t(zoomed ? 'imagePreviewZoomOut' : 'imagePreviewZoomIn')}
          </button>
          <button ref={closeRef} type="button" className="image-preview-close" onClick={onClose}>
            {t('closePreview')}
          </button>
        </div>
        <div className={`image-preview-canvas${zoomed ? ' is-zoomed' : ''}`} onMouseDown={onClose}>
          <img
            src={src}
            alt={alt}
            className={zoomed ? 'is-zoomed' : undefined}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => setZoomed((current) => !current)}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}
