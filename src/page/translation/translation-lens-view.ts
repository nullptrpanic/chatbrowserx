import type { TranslationLensOptions } from '../../translation/region-translation';
import { createPageOverlayHost, type PageOverlayHost } from '../overlay-host';

/** UI only: a clipped observation window. It never captures, translates or invalidates content. */
export class TranslationLensView {
  readonly host: HTMLElement;
  readonly sheet: HTMLElement;
  readonly domLayer: HTMLElement;
  readonly action: HTMLButtonElement;
  private readonly overlay: PageOverlayHost;
  private readonly frame: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly noticeText: Text;
  private readonly pageChangedBadge: HTMLElement;
  private point: { x: number; y: number };
  private scale = 1;
  private animation = 0;
  private statusKey = '';
  private lastWidth = -1;
  private lastHeight = -1;

  constructor(
    doc: Document,
    private readonly view: Window,
    private readonly options: TranslationLensOptions,
    private readonly changed: () => void,
    private readonly exit: () => void,
    private readonly refresh: () => void,
  ) {
    this.overlay = createPageOverlayHost({
      document: doc,
      name: 'translation',
      shadowMode: 'closed',
      ariaLabel: 'Region translation',
      pointerEvents: 'none',
      overflow: 'hidden',
    });
    this.host = this.overlay.host;
    const style = doc.createElement('style');
    style.textContent = `
      .frame{position:absolute;box-sizing:border-box;border:1.5px solid #769dea;border-radius:16px;box-shadow:0 4px 24px #21386224}
      :host([data-status="error"]) .frame{border-color:#df5968}
      .notice{position:absolute;box-sizing:border-box;max-width:calc(100vw - 16px);height:28px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#45618d;background:#fffffff2;padding:4px 9px;border-radius:7px;font:13px/20px Arial;box-shadow:0 2px 10px #21386215;pointer-events:auto}
      :host([data-status="error"]) .notice{color:#b92738}
      .notice .hint{cursor:pointer}
      .notice .hint:hover{text-decoration:underline}
      .notice .changed{color:#995700;font-weight:600;cursor:pointer}
      .notice .changed:hover{text-decoration:underline}
      .notice .changed[hidden]{display:none}
      .notice > button{pointer-events:auto;cursor:pointer;border:0;background:transparent;color:inherit;font:inherit;padding:0 6px;text-decoration:underline}
    `;
    this.sheet = doc.createElement('div');
    Object.assign(this.sheet.style, {
      position: 'absolute',
      inset: '0',
      willChange: 'clip-path',
    });
    this.domLayer = doc.createElement('div');
    this.sheet.append(this.domLayer);
    this.frame = doc.createElement('div');
    this.frame.className = 'frame';
    this.notice = doc.createElement('div');
    this.notice.className = 'notice';
    this.notice.setAttribute('role', 'status');
    this.action = doc.createElement('button');
    this.action.type = 'button';
    this.action.hidden = true;
    const hint = doc.createElement('span');
    hint.className = 'hint';
    hint.setAttribute('role', 'button');
    hint.textContent = options.refreshText ?? 'Alt+R / Option+R: retranslate';
    hint.addEventListener('click', () => this.refresh());
    this.pageChangedBadge = doc.createElement('span');
    this.pageChangedBadge.className = 'changed';
    this.pageChangedBadge.dataset.translationPageChanged = '';
    this.pageChangedBadge.textContent = ` · ${options.pageChangedText ?? 'Page updated'}`;
    this.pageChangedBadge.title = options.refreshText ?? 'Alt+R / Option+R: retranslate';
    this.pageChangedBadge.hidden = true;
    this.pageChangedBadge.addEventListener('click', () => this.refresh());
    this.noticeText = doc.createTextNode('');
    this.notice.append(hint, this.pageChangedBadge, this.noticeText, this.action);
    this.overlay.shadow.append(style, this.sheet, this.frame, this.notice);
    this.point = { x: view.innerWidth / 2, y: view.innerHeight / 2 };
    view.addEventListener('pointermove', this.move);
    view.addEventListener('wheel', this.zoom, { passive: false });
    view.addEventListener('keydown', this.key, true);
  }

  private maximumScale() {
    return Math.max(0.5, this.view.innerWidth / 500, this.view.innerHeight / 260);
  }
  bounds() {
    const width = Math.max(1, Math.min(this.view.innerWidth, 500 * this.scale));
    const height = Math.max(1, Math.min(this.view.innerHeight, 260 * this.scale));
    return {
      x: Math.max(0, Math.min(this.view.innerWidth - width, this.point.x - width / 2)),
      y: Math.max(0, Math.min(this.view.innerHeight - height, this.point.y - height / 2)),
      width,
      height,
    };
  }
  redraw = () => {
    if (this.animation) return;
    this.animation = this.view.requestAnimationFrame(() => {
      this.animation = 0;
      this.scale = Math.min(this.scale, this.maximumScale());
      const r = this.bounds();
      // The lens uses viewport CSS pixels even when the page zooms its <html> element.
      this.overlay.syncZoom();
      this.frame.style.left = `${r.x}px`;
      this.frame.style.top = `${r.y}px`;
      if (this.lastWidth !== r.width) {
        this.lastWidth = r.width;
        this.frame.style.width = `${r.width}px`;
      }
      if (this.lastHeight !== r.height) {
        this.lastHeight = r.height;
        this.frame.style.height = `${r.height}px`;
      }
      this.sheet.style.clipPath = `inset(${r.y}px ${this.view.innerWidth - r.x - r.width}px ${this.view.innerHeight - r.y - r.height}px ${r.x}px round 16px)`;
      Object.assign(this.notice.style, {
        left: `${r.x}px`,
        // Prefer immediately outside the upper-left corner. At the viewport edge
        // keep the hint visible without reducing the lens's translatable area.
        top: `${Math.max(0, r.y - 34)}px`,
        maxWidth: `${this.view.innerWidth - r.x}px`,
      });
      this.changed();
    });
  };
  status(value: 'waiting' | 'loading' | 'ready' | 'error' | 'unsupported', failure?: string) {
    const key = `${value}:${failure ?? ''}`;
    if (this.statusKey === key) return;
    this.statusKey = key;
    this.host.dataset.status = value;
    this.noticeText.textContent =
      value === 'ready'
        ? ''
        : ` · ${
            value === 'error'
              ? `${this.options.errorText} (${failure}) `
              : value === 'unsupported'
                ? this.options.unsupportedText
                : this.options.loadingText
          }`;
    this.action.hidden = value !== 'error';
    this.action.textContent = value === 'error' ? this.options.retryText : '';
  }
  setPageChanged(changed: boolean) {
    if (changed) this.host.dataset.pageChanged = 'true';
    else delete this.host.dataset.pageChanged;
    this.pageChangedBadge.hidden = !changed;
  }
  private move = (event: PointerEvent) => {
    if (
      event.composedPath().includes(this.host) ||
      (this.point.x === event.clientX && this.point.y === event.clientY)
    )
      return;
    this.point = { x: event.clientX, y: event.clientY };
    this.redraw();
  };
  private zoom = (event: WheelEvent) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    this.scale = Math.max(
      0.5,
      Math.min(this.maximumScale(), this.scale * Math.exp(-event.deltaY * 0.005)),
    );
    this.redraw();
  };
  private key = (event: KeyboardEvent) => {
    if (event.key === 'Escape') this.exit();
    if (
      event.code !== 'KeyR' ||
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.repeat ||
      event.isComposing ||
      event.defaultPrevented ||
      event.getModifierState('AltGraph')
    )
      return;
    // Pages often autofocus a search input. This explicit lens shortcut still
    // works there; prevent insertion without reading or modifying the draft.
    event.preventDefault();
    event.stopPropagation();
    this.refresh();
  };
  close() {
    this.view.cancelAnimationFrame(this.animation);
    this.view.removeEventListener('pointermove', this.move);
    this.view.removeEventListener('wheel', this.zoom);
    this.view.removeEventListener('keydown', this.key, true);
    this.overlay.destroy();
  }
}
