import { registerPageOverlayHost } from './page-overlay-registry';

export interface PageOverlayHostOptions {
  readonly document: Document;
  readonly name: string;
  readonly shadowMode?: ShadowRootMode;
  readonly ariaLabel?: string;
  readonly pointerEvents?: 'none' | 'auto';
  readonly visibility?: 'visible';
  readonly overflow?: 'hidden';
  readonly replaceExisting?: boolean;
}

export interface PageOverlayHost {
  readonly host: HTMLDivElement;
  readonly shadow: ShadowRoot;
  syncZoom(): void;
  destroy(): void;
}

/** Returns the document root's effective CSS zoom factor (1 when unzoomed). */
export function rootCssZoom(doc: Document): number {
  return doc.documentElement?.currentCSSZoom || 1;
}

/**
 * Mounts an isolated Shadow DOM page overlay host with inverse root-zoom compensation
 * and registers it with the shared screenshot-hiding registry.
 */
export function createPageOverlayHost(options: PageOverlayHostOptions): PageOverlayHost {
  const { document: doc, name, shadowMode = 'closed' } = options;
  if (options.replaceExisting) {
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(name)
        : name.replace(/["\\]/g, '\\$&');
    doc
      .querySelectorAll(`[data-chatbrowserx-overlay="${escaped}"]`)
      .forEach((node) => node.remove());
  }
  const host = doc.createElement('div');
  host.dataset.chatbrowserxOverlay = name;
  if (options.ariaLabel !== undefined) {
    host.setAttribute('aria-label', options.ariaLabel);
  }
  let lastZoom = '';
  const syncZoom = (): void => {
    const next = String(1 / rootCssZoom(doc));
    if (next !== lastZoom) {
      lastZoom = next;
      host.style.zoom = next;
    }
  };
  Object.assign(host.style, {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    zIndex: '2147483647',
    ...(options.pointerEvents === undefined ? {} : { pointerEvents: options.pointerEvents }),
    ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
    ...(options.overflow === undefined ? {} : { overflow: options.overflow }),
  });
  syncZoom();
  const shadow = host.attachShadow({ mode: shadowMode });
  (doc.documentElement ?? doc.body).append(host);
  const unregister = registerPageOverlayHost(host);
  let destroyed = false;
  return {
    host,
    shadow,
    syncZoom,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      unregister();
      host.remove();
    },
  };
}
