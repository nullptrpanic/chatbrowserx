import { useEffect, useState } from 'react';

export interface ImagePreviewOverlayProps {
  readonly src: string;
  readonly alt: string;
  readonly view: Window;
  readonly language?: string | undefined;
  readonly onClose: () => void;
}

interface PreviewLabels {
  readonly dialog: string;
  readonly close: string;
  readonly zoomIn: string;
  readonly zoomOut: string;
}

function previewLabels(language: string): PreviewLabels {
  const normalized = language.toLowerCase();
  if (normalized.startsWith('zh')) {
    return {
      dialog: '图片预览',
      close: '关闭预览',
      zoomIn: '1:1 原图',
      zoomOut: '适应窗口',
    };
  }
  if (normalized.startsWith('ja')) {
    return {
      dialog: '画像プレビュー',
      close: '閉じる',
      zoomIn: '原寸表示',
      zoomOut: '画面に合わせる',
    };
  }
  return {
    dialog: 'Image preview',
    close: 'Close preview',
    zoomIn: 'Actual size',
    zoomOut: 'Fit to view',
  };
}

/** Renders one isolated image preview across the complete browser viewport with 1:1 zoom toggle. */
export function ImagePreviewOverlay({
  src,
  alt,
  view,
  language,
  onClose,
}: ImagePreviewOverlayProps) {
  const [zoomed, setZoomed] = useState(false);
  const labels = previewLabels(language ?? view.navigator.language);

  useEffect(() => {
    setZoomed(false);
  }, [src]);

  return (
    <div className="cbx-image-preview" role="dialog" aria-modal="true" aria-label={labels.dialog}>
      <style>{`
        :host { all: initial; color-scheme: dark; }
        *, *::before, *::after { box-sizing: border-box; }
        .cbx-image-preview { position: fixed; inset: 0; display: grid; min-width: 0; min-height: 0; grid-template-rows: auto minmax(0, 1fr); padding: 14px 16px 16px; color: #f6f8fc; background: rgba(5, 8, 14, .82); font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        .cbx-image-preview-toolbar { display: flex; justify-content: flex-end; gap: 8px; padding-bottom: 10px; }
        .cbx-image-preview-btn { min-height: 34px; padding: 0 12px; border: 1px solid rgba(255,255,255,.18); border-radius: 8px; color: #f6f8fc; background: #202735; font: inherit; font-weight: 600; cursor: pointer; }
        .cbx-image-preview-btn:hover { background: #2b3548; }
        .cbx-image-preview-btn:focus-visible { outline: 2px solid #8bb4ff; outline-offset: 2px; }
        .cbx-image-preview-canvas { display: grid; min-width: 0; min-height: 0; place-items: center; overflow: auto; }
        .cbx-image-preview-canvas.is-zoomed { place-items: start center; }
        img { display: block; max-width: 100%; max-height: 100%; border-radius: 10px; object-fit: contain; box-shadow: 0 12px 36px rgba(0,0,0,.32); cursor: zoom-in; }
        img.is-zoomed { max-width: none; max-height: none; cursor: zoom-out; }
      `}</style>
      <div className="cbx-image-preview-toolbar">
        <button
          type="button"
          className="cbx-image-preview-btn"
          aria-pressed={zoomed}
          onClick={() => setZoomed((current) => !current)}
        >
          {zoomed ? labels.zoomOut : labels.zoomIn}
        </button>
        <button
          autoFocus
          type="button"
          className="cbx-image-preview-btn cbx-image-preview-close"
          onClick={onClose}
        >
          {labels.close}
        </button>
      </div>
      <div className={`cbx-image-preview-canvas${zoomed ? ' is-zoomed' : ''}`} onClick={onClose}>
        <img
          src={src}
          alt={alt}
          className={zoomed ? 'is-zoomed' : undefined}
          onClick={(event) => {
            event.stopPropagation();
            setZoomed((current) => !current);
          }}
        />
      </div>
    </div>
  );
}
