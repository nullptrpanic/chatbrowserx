import { translationClipBox } from './translation-clipping';
import { intersectRegions, type TranslationRect } from './translation-regions';

export type TranslationClipResult =
  | { kind: 'visible'; rect: TranslationRect }
  | { kind: 'hidden'; reason: 'style' | 'empty-clip' }
  | { kind: 'uncertain'; rect: TranslationRect; reason: 'clip-shape' | 'clip-relationship' };

export interface TranslationElementFacts {
  box: TranslationRect;
  /** Overflow scrollport, in viewport CSS pixels (not a text content budget). */
  contentBox: TranslationRect;
  zoom: number;
  display: string;
  position: string;
  visibility: string;
  opacity: string;
  contentVisibility: string;
  overflowX: string;
  overflowY: string;
  contain: string;
  transform: string;
  translate: string;
  scale: string;
  rotate: string;
  filter: string;
  backdropFilter: string;
  perspective: string;
  containerType: string;
  willChange: string;
  clip: TranslationClipResult | undefined;
  hidden: boolean;
  /** This box has an empty scrollport; descendants may still escape its containing block. */
  emptyOverflow: boolean;
}

interface ClipOptions {
  boundary?: Element | null;
  includeSelf?: boolean;
  /** Renderer-owned auto-height float shells may grow in the readonly copy. */
  unboundedY?: ReadonlySet<Element>;
}

export interface TranslationGeometry {
  facts(element: Element): Readonly<TranslationElementFacts>;
  clip(rect: TranslationRect, node: Node, options?: ClipOptions): TranslationClipResult;
}

const copyRect = ({ x, y, width, height }: TranslationRect): TranslationRect => ({
  x,
  y,
  width,
  height,
});
const clipsOverflow = (value: string) => /^(hidden|clip|auto|scroll)$/.test(value);
const isOverflowVisible = (value: string) => !value || value === 'visible';
const hasEffect = (value: string) => !!value && value !== 'none';
const hasPaintContainment = (contain: string) => /\b(paint|strict|content)\b/.test(contain);
const hasLayoutOrPaintContainment = (contain: string, contentVisibility: string) =>
  /\b(layout|paint|strict|content)\b/.test(contain) ||
  (!!contentVisibility && contentVisibility !== 'visible');

interface InternalElementFacts extends TranslationElementFacts {
  paintBox: TranslationRect | undefined;
}

/** Target paint must be supported; native protection instead retains uncertain bounds. */
export const visibleTranslationRect = (result: TranslationClipResult): TranslationRect | null =>
  result.kind === 'visible' ? result.rect : null;

/** One synchronous read/paint batch. Never retain this cache across a request or DOM writes. */
export function createTranslationGeometry(view: Window): TranslationGeometry {
  const cache = new Map<Element, Readonly<InternalElementFacts>>();
  const viewportBox = (doc: Document): TranslationRect => {
    const scroller = doc.scrollingElement ?? doc.documentElement;
    return {
      x: 0,
      y: 0,
      width: scroller && scroller.clientWidth > 0 ? scroller.clientWidth : view.innerWidth,
      height: scroller && scroller.clientHeight > 0 ? scroller.clientHeight : view.innerHeight,
    };
  };
  const paddingBox = (
    box: TranslationRect,
    s: CSSStyleDeclaration,
    zoom: number,
  ): TranslationRect => {
    const left = (parseFloat(s.borderLeftWidth) || 0) * zoom;
    const right = (parseFloat(s.borderRightWidth) || 0) * zoom;
    const top = (parseFloat(s.borderTopWidth) || 0) * zoom;
    const bottom = (parseFloat(s.borderBottomWidth) || 0) * zoom;
    return {
      x: box.x + left,
      y: box.y + top,
      width: Math.max(0, box.width - left - right),
      height: Math.max(0, box.height - top - bottom),
    };
  };
  const facts = (el: Element): Readonly<InternalElementFacts> => {
    const cached = cache.get(el);
    if (cached) return cached;
    const doc = el.ownerDocument;
    const root = doc.documentElement;
    const s = view.getComputedStyle(el);
    const box = copyRect(el.getBoundingClientRect());
    const zoom = el.currentCSSZoom || 1;
    const localClip = translationClipBox(el, s, box, zoom);
    const overflowX = s.overflowX || s.overflow;
    const overflowY = s.overflowY || s.overflow;
    // Per CSS Overflow 3 viewport propagation, root overflow (and body overflow when root
    // overflow is visible without layout/paint containment) applies to the viewport, not the
    // element's scrolled box. Root clientWidth/clientHeight already report viewport CSS pixels
    // rather than zoomed document-relative box dimensions.
    let viewportOverflow = false;
    if (el === root) {
      viewportOverflow = true;
    } else if (el === doc.body && root) {
      const rootFacts = facts(root);
      viewportOverflow =
        isOverflowVisible(rootFacts.overflowX) &&
        isOverflowVisible(rootFacts.overflowY) &&
        !hasLayoutOrPaintContainment(rootFacts.contain, rootFacts.contentVisibility) &&
        !hasLayoutOrPaintContainment(s.contain, s.contentVisibility);
    }
    const contentBox = viewportOverflow
      ? viewportBox(doc)
      : {
          x: box.x + el.clientLeft * zoom,
          y: box.y + el.clientTop * zoom,
          width: el.clientWidth * zoom,
          height: el.clientHeight * zoom,
        };
    const paintBox =
      hasPaintContainment(s.contain) && (el === root || el === doc.scrollingElement)
        ? paddingBox(box, s, zoom)
        : undefined;
    const result: InternalElementFacts = {
      box,
      contentBox,
      paintBox,
      zoom,
      display: s.display,
      position: s.position || 'static',
      visibility: s.visibility,
      opacity: s.opacity,
      contentVisibility: s.contentVisibility,
      overflowX,
      overflowY,
      contain: s.contain,
      transform: s.transform,
      translate: s.translate || 'none',
      scale: s.scale || 'none',
      rotate: s.rotate || 'none',
      filter: s.filter,
      backdropFilter: s.backdropFilter || 'none',
      perspective: s.perspective,
      containerType: s.containerType || 'normal',
      willChange: s.willChange,
      clip:
        localClip === undefined
          ? undefined
          : localClip === null
            ? { kind: 'uncertain', rect: box, reason: 'clip-shape' }
            : localClip.width <= 0 || localClip.height <= 0
              ? { kind: 'hidden', reason: 'empty-clip' }
              : { kind: 'visible', rect: localClip },
      hidden:
        s.display === 'none' ||
        /^(hidden|collapse)$/.test(s.visibility) ||
        s.opacity === '0' ||
        s.contentVisibility === 'hidden',
      emptyOverflow:
        !['inline', 'contents'].includes(s.display) &&
        !viewportOverflow &&
        ((clipsOverflow(overflowX) && box.width === 0) ||
          (clipsOverflow(overflowY) && box.height === 0)),
    };
    cache.set(el, result);
    return result;
  };
  const containingBlock = (f: Readonly<TranslationElementFacts>, position: string) =>
    (position === 'absolute' && f.position !== 'static') ||
    hasEffect(f.transform) ||
    hasEffect(f.translate) ||
    hasEffect(f.scale) ||
    hasEffect(f.rotate) ||
    hasEffect(f.filter) ||
    hasEffect(f.backdropFilter) ||
    hasEffect(f.perspective) ||
    (!!f.containerType && f.containerType !== 'normal') ||
    /\b(layout|paint|strict|content)\b/.test(f.contain) ||
    /\b(transform|translate|scale|rotate|filter|backdrop-filter|perspective)\b/.test(
      f.willChange,
    ) ||
    f.contentVisibility === 'auto';

  return {
    facts,
    clip(box, node, options = {}) {
      let visible: TranslationRect | null = copyRect(box);
      let uncertainty: 'clip-shape' | 'clip-relationship' | undefined;
      let escaped: string | undefined;
      const origin = node instanceof Element ? node : node.parentElement;
      // Overflow on an intermediate ancestor does not clip an abs/fixed descendant
      // whose containing block is outside it. Transforms/containment can establish
      // that block even for fixed descendants; offsetParent alone cannot prove it.
      if (node instanceof Element && /^(absolute|fixed)$/.test(facts(node).position))
        escaped = facts(node).position;
      for (
        let el = options.includeSelf && node instanceof Element ? node : node.parentElement;
        el && el !== options.boundary && visible;
        el = el.parentElement
      ) {
        const f = facts(el);
        if (f.hidden) return { kind: 'hidden', reason: 'style' };
        if (f.clip?.kind === 'hidden') return f.clip;
        if (f.clip?.kind === 'uncertain') uncertainty = f.clip.reason;
        if (f.clip?.kind === 'visible') visible = intersectRegions(visible, f.clip.rect);
        if (!visible) break;
        if (el !== origin && escaped && containingBlock(f, escaped)) escaped = undefined;
        const ownBox = el === origin && node instanceof Element;
        const paintContainment = hasPaintContainment(f.contain);
        // Overflow/paint containment clips descendants at the padding edge, not
        // this element's own painted border. Local clip-path and ancestor clips
        // still apply to both. Native bounds and foreground cutouts must agree.
        if (!ownBox && (!escaped || paintContainment)) {
          if (f.paintBox) {
            visible = intersectRegions(visible, f.paintBox);
            if (!visible) break;
          }
          const x = (paintContainment && !f.paintBox) || clipsOverflow(f.overflowX);
          const y =
            (paintContainment && !f.paintBox) ||
            (clipsOverflow(f.overflowY) && !options.unboundedY?.has(el));
          // Inline boxes do not establish overflow scrollports.
          if ((x || y) && !['inline', 'contents'].includes(f.display))
            visible = intersectRegions(visible, {
              x: x ? f.contentBox.x : visible.x,
              y: y ? f.contentBox.y : visible.y,
              width: x ? f.contentBox.width : visible.width,
              height: y ? f.contentBox.height : visible.height,
            });
        }
        if (!escaped && /^(absolute|fixed)$/.test(f.position)) escaped = f.position;
      }
      if (!visible || visible.width <= 0 || visible.height <= 0)
        return { kind: 'hidden', reason: 'empty-clip' };
      return uncertainty
        ? { kind: 'uncertain', rect: visible, reason: uncertainty }
        : { kind: 'visible', rect: visible };
    },
  };
}
