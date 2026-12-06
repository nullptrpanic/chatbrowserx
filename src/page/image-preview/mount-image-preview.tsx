import { createRoot } from 'react-dom/client';
import { createPageOverlayHost } from '../overlay-host';
import { ImagePreviewOverlay } from './ImagePreviewOverlay';

export interface PageImagePreviewInput {
  readonly src: string;
  readonly alt: string;
  readonly language?: 'zh-CN' | 'en' | 'ja' | undefined;
}

const activePreviews = new WeakMap<Document, () => void>();

/** Closes any mounted full-page image preview in the target document. */
export function closePageImagePreview(document: Document = globalThis.document): void {
  activePreviews.get(document)?.();
}

/** Mounts one replaceable full-page preview inside an isolated closed Shadow Root. */
export function openPageImagePreview(
  preview: PageImagePreviewInput,
  document: Document = globalThis.document,
  view: Window = globalThis.window,
): void {
  activePreviews.get(document)?.();

  const overlay = createPageOverlayHost({
    document,
    name: 'image-preview',
    shadowMode: 'closed',
    visibility: 'visible',
  });
  const mount = document.createElement('div');
  overlay.shadow.append(mount);
  const root = createRoot(mount);
  let closed = false;

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') close();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    view.removeEventListener('keydown', handleKeyDown, true);
    root.unmount();
    overlay.destroy();
    if (activePreviews.get(document) === close) activePreviews.delete(document);
  }

  view.addEventListener('keydown', handleKeyDown, true);
  activePreviews.set(document, close);
  root.render(
    <ImagePreviewOverlay
      src={preview.src}
      alt={preview.alt}
      language={preview.language}
      view={view}
      onClose={close}
    />,
  );
}
