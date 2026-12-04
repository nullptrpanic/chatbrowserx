import {
  MAX_TRANSLATION_BATCH_CHARS,
  MAX_TRANSLATION_TEXT_BLOCKS,
  MAX_TRANSLATION_TEXT_CHARS,
  type TranslationTextResult,
  type TranslationTexts,
} from '../../translation/region-translation';
import { intersectRegions, subtractRegions, type TranslationRect } from './translation-regions';
import {
  escapeTranslationText,
  translationSegments,
  validateTranslationMarkup,
} from '../../translation/translation-markup';
import { translationTypography, type TranslationTextSource } from './translation-text-layout';
import {
  TranslationStructureLayout,
  translationImageUrl,
  type TranslationNativeSurface,
  type TranslationLayoutRejection,
} from './translation-structure-layout';
import { createTranslationGeometry } from './translation-geometry';
import { translationEditable } from './translation-editability';
import {
  isTranslationDocumentPlaceholder,
  isTranslationDocumentText,
  translationDocumentWatermark,
  type TranslationWatermark,
} from './translation-document';

export const MAX_PREFETCH_BLOCKS = 200;
export const MAX_PREFETCH_CHARS = 80_000;
export const TARGET_TRANSLATION_BATCH_BLOCKS = 16;
export const TARGET_TRANSLATION_BATCH_CHARS = 2_400;
const MAX_OFFSCREEN_CACHE_ENTRIES = 512;
const CHROME_CONTAINER_SELECTOR =
  'header,nav,footer,[role="navigation"],[role="banner"],[role="contentinfo"]';

const ignored =
  'script,style,noscript,template,pre,input,textarea,select,[hidden],[data-chatbrowserx-overlay]';
const ACCESSIBILITY_LOCK_SELECTOR = '[inert],[aria-hidden="true"]';
const CONTENT_CONTAINER_SELECTOR = 'main,article,section';
const CONTENT_DESCENDANT_SELECTOR = 'main,article,section,h1,h2,h3,h4,h5,h6,p,ul,ol,table';

/**
 * Exclude decorative/icon aria-hidden elements (watermarks, rank badges, bullets, SVGs),
 * but keep visible page content containers that a dropdown or modal temporarily marks
 * `aria-hidden="true"` or `inert` for screen-reader focus trapping.
 */
export function isIgnoredAccessibilityElement(el: Element, view: Window | null): boolean {
  if (!el.matches(ACCESSIBILITY_LOCK_SELECTOR)) return false;
  const isContentContainer =
    el.matches(CONTENT_CONTAINER_SELECTOR) ||
    el.querySelector(CONTENT_DESCENDANT_SELECTOR) !== null;
  if (!isContentContainer) return true;
  if (!view) return false;
  const style = view.getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    style.contentVisibility === 'hidden'
  )
    return true;
  const opacity = parseFloat(style.opacity);
  if (Number.isFinite(opacity) && opacity < 0.35) return true;
  if (
    style.transform &&
    style.transform !== 'none' &&
    !/^matrix\(1, 0, 0, 1,/.test(style.transform)
  )
    return true;
  return false;
}
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const inline = (style: CSSStyleDeclaration) => ['inline', 'contents'].includes(style.display);
const MAX_DISCOVERY_NODES = 10000;
type DiscoveryBoundary = 'node-budget' | 'text-budget' | 'excluded' | 'native' | 'geometry';
const rect = (r: DOMRect): TranslationRect => ({
  x: r.x,
  y: r.y,
  width: r.width,
  height: r.height,
});

type SourceBlock = TranslationTextSource;
interface TextEntry extends SourceBlock {
  id: string;
  ownerText: string;
  translation?: string;
  preview?: string;
  refreshing?: boolean;
}

/** Complete nearby source blocks (or a bounded static page snapshot when area is null). */
function collect(
  doc: Document,
  view: Window,
  area: TranslationRect | null,
  revealed = new Map<Text, TranslationRect[]>(),
  budget?: { maxBlocks: number; maxChars: number },
) {
  const geometry = createTranslationGeometry(view);
  const pageUnboundedY =
    area === null
      ? new Set(
          [doc.scrollingElement, doc.documentElement, doc.body].filter(
            (el): el is Element =>
              el instanceof Element && /^(auto|scroll)$/.test(view.getComputedStyle(el).overflowY),
          ),
        )
      : undefined;
  const revealedParents = new Set<Element>();
  for (const node of revealed.keys())
    for (
      let parent = node instanceof Element ? node : node.parentElement;
      parent && !revealedParents.has(parent);
      parent = parent.parentElement
    )
      revealedParents.add(parent);
  const visited = new Set<Node>();
  const boundaries = new Map<DiscoveryBoundary, Set<Node>>();
  const boundary = (reason: DiscoveryBoundary, node: Node) => {
    const nodes = boundaries.get(reason) ?? new Set<Node>();
    nodes.add(node);
    boundaries.set(reason, nodes);
  };
  const visit = (node: Node) => {
    // Exhaustion stops admitting new source nodes; it must not invalidate the
    // complete blocks already inspected earlier in this same bounded pass.
    if (visited.has(node)) return true;
    if (visited.size >= MAX_DISCOVERY_NODES) {
      boundary('node-budget', doc);
      return false;
    }
    visited.add(node);
    return true;
  };
  const owners = new Set<Element>(),
    unsupported: TranslationRect[] = [],
    native: TranslationNativeSurface[] = [],
    pinned: Element[] = [],
    watermarks: TranslationWatermark[] = [];
  const visible = (el: Element) => {
    const facts = geometry.facts(el);
    const disclosure = el.parentElement?.matches('details:not([open])');
    const result =
      !el.matches(ignored) &&
      !isIgnoredAccessibilityElement(el, view) &&
      !isTranslationDocumentPlaceholder(el) &&
      (!disclosure || el === el.parentElement?.querySelector('summary')) &&
      !facts.hidden &&
      facts.clip?.kind !== 'hidden';
    if (!result) boundary('excluded', el);
    return result;
  };
  const hasVisibleText = (root: Element) => {
    const scan = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!visit(node)) return NodeFilter.FILTER_ACCEPT;
        if (node instanceof Element)
          return visible(node) ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT;
        return !translationEditable(node.parentElement) &&
          /[\p{L}\p{N}]/u.test(node.textContent ?? '')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    });
    const found = scan.nextNode();
    return found !== null && visit(found);
  };
  if (!doc.body) return { blocks: [], native, unsupported, watermarks, pinned, boundaries };
  // TreeWalker does not visit these ancestors; include them in the same discovery budget.
  for (const root of [doc.documentElement, doc.body]) {
    visit(root);
    if (!visible(root))
      return {
        blocks: [],
        native,
        unsupported,
        watermarks,
        pinned,
        boundaries,
      };
    if (geometry.facts(root).clip?.kind === 'uncertain') {
      boundary('geometry', root);
      return {
        blocks: [],
        native,
        unsupported: area ? [area] : [],
        watermarks,
        pinned,
        boundaries,
      };
    }
  }
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      // FILTER_REJECT nodes never reach nextNode(). Count them here, then return once
      // over budget so the outer loop can stop without inspecting the remaining subtree.
      if (!visit(node)) return NodeFilter.FILTER_ACCEPT;
      if (node.nodeType === Node.TEXT_NODE)
        return node.textContent?.trim() &&
          !translationEditable(node.parentElement) &&
          !node.parentElement?.matches('details:not([open])')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      const el = node as Element;
      if (!visible(el)) return NodeFilter.FILTER_REJECT;
      // Editable containers may contain explicit read-only document islands.
      if (translationEditable(el)) return NodeFilter.FILTER_SKIP;
      const r = rect(el.getBoundingClientRect());
      // An offscreen ancestor does not imply offscreen descendants: fixed islands
      // and visible overflow can escape it before any cached identity exists.
      // Prune offscreen leaves, not unknown subtrees; keep the same single bounded
      // walk and range/clip visibility checks below, without a second discovery pass.
      if (
        area &&
        el.childElementCount === 0 &&
        r.width > 0 &&
        r.height > 0 &&
        !intersectRegions(r, area) &&
        !revealedParents.has(el)
      )
        return NodeFilter.FILTER_REJECT;
      const style = view.getComputedStyle(el);
      const watermark = translationDocumentWatermark(el, view);
      if (watermark) {
        watermarks.push(watermark);
        return NodeFilter.FILTER_REJECT;
      }
      // An ordinary positioned stacking context can host a foreground menu too.
      // Its native paint must survive even when no text inside it needs translation.
      if (
        pinned.length < 64 &&
        (['fixed', 'sticky'].includes(style.position) ||
          (style.position !== 'static' && Number(style.zIndex) > 0))
      )
        pinned.push(el);
      const icon = el.matches('svg')
        ? el
        : el.childElementCount === 1 && el.firstElementChild?.matches('svg')
          ? el.firstElementChild
          : null;
      // Decorative icons are not translatable DOM text.
      if (
        icon &&
        r.width <= 48 &&
        r.height <= 48 &&
        !el.textContent?.trim() &&
        !icon.querySelector('text,foreignObject,image,use')
      )
        return NodeFilter.FILTER_REJECT;
      const painted =
        geometry.facts(el).clip?.kind === 'uncertain' ||
        el.matches('img,canvas,video,iframe,object,embed') ||
        (el.matches('svg') && (r.width > 48 || el.querySelector('text,foreignObject') !== null)) ||
        !/^(?:none|matrix\(1, 0, 0, 1, -?[\d.]+, -?[\d.]+\))?$/.test(style.transform) ||
        (style.filter && style.filter !== 'none') ||
        (style.mixBlendMode && style.mixBlendMode !== 'normal') ||
        el.shadowRoot !== null;
      if (painted) {
        boundary(geometry.facts(el).clip?.kind === 'uncertain' ? 'geometry' : 'native', el);
        if (r.width > 0 && r.height > 0) {
          // Unsupported composited DOM is native paint too, not spare backdrop.
          // Passive images remain copyable without an image-translation path.
          if (
            geometry.facts(el).clip?.kind === 'uncertain' ||
            (!el.matches('img,svg') && !translationImageUrl(el)) ||
            el.shadowRoot
          )
            native.push({ ...r, element: el });
          // Media is intentionally left unchanged in text-only translation. Only DOM text
          // behind unsupported compositing warrants a text-translation warning.
          if (!el.matches('img,canvas,video,iframe,object,embed,svg') && hasVisibleText(el))
            unsupported.push(r);
        }
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node: Node | null;
  while ((node = walker.nextNode()) && visit(node)) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    let owner = node.parentElement;
    while (
      owner?.parentElement &&
      inline(view.getComputedStyle(owner)) &&
      !translationEditable(owner.parentElement) &&
      !owner.parentElement.matches('details:not([open])')
    )
      owner = owner.parentElement;
    if (owner && owner.getBoundingClientRect().width > 0) owners.add(owner);
  }
  const isUnsupportedInline = (el: Element, style: CSSStyleDeclaration) =>
    geometry.facts(el).clip?.kind === 'uncertain' ||
    el.matches('img,canvas,video,iframe,object,embed,svg') ||
    !/^(?:none|matrix\(1, 0, 0, 1, -?[\d.]+, -?[\d.]+\))?$/.test(style.transform) ||
    (!!style.filter && style.filter !== 'none') ||
    (!!style.mixBlendMode && style.mixBlendMode !== 'normal') ||
    el.shadowRoot !== null;
  const blocks: SourceBlock[] = [];
  const seenKeys = new Set<Node>();
  let totalChars = 0;
  for (const owner of owners) {
    if (budget && (blocks.length >= budget.maxBlocks || totalChars >= budget.maxChars)) break;
    let run: Text[] = [];
    const runs: Text[][] = [run];
    const texts = doc.createTreeWalker(owner, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!visit(n)) return NodeFilter.FILTER_ACCEPT;
        if (n.nodeType === Node.TEXT_NODE)
          return translationEditable(n.parentElement)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT;
        const el = n as Element;
        if (isTranslationDocumentPlaceholder(el)) return NodeFilter.FILTER_REJECT;
        const style = view.getComputedStyle(el);
        if (el.tagName !== 'BR' && visible(el) && inline(style) && !isUnsupportedInline(el, style))
          return NodeFilter.FILTER_SKIP;
        if (run.length) {
          run = [];
          runs.push(run);
        }
        return NodeFilter.FILTER_REJECT;
      },
    });
    while ((node = texts.nextNode()) && visit(node))
      if (node.nodeType === Node.TEXT_NODE) run.push(node as Text);
    // A partially admitted paragraph is not a complete translation target.
    // Other owners fully visited before the limit still remain usable.
    if (node) continue;
    const nonEmptyRuns = runs.filter((item) => normalize(item.map((n) => n.data).join('')));
    const groupedRuns = nonEmptyRuns.map((nodes) => {
      // Independent labels keep their native link bounds. Mixed prose stays a complete paragraph.
      const links = new Map<Element, Text[]>();
      let prose = false;
      for (const n of nodes) {
        const link = n.parentElement?.closest('a[href]');
        if (link && owner.contains(link)) {
          const label = links.get(link) ?? [];
          label.push(n);
          links.set(link, label);
        } else if (/[\p{L}\p{N}]/u.test(n.data)) prose = true;
      }
      return !prose && links.size ? [...links.entries()] : ([[owner, nodes]] as const);
    });
    const sourceOwnerCounts = new Map<Element, number>();
    for (const groups of groupedRuns) {
      for (const [sourceOwner] of groups) {
        sourceOwnerCounts.set(sourceOwner, (sourceOwnerCounts.get(sourceOwner) ?? 0) + 1);
      }
    }
    for (const groups of groupedRuns) {
      for (const [sourceOwner, nodes] of groups) {
        const raw = nodes.map((n) => n.data).join('');
        const plain = normalize(raw);
        // Symbol-only icon fonts are decoration, not translatable labels.
        if (!/[\p{L}\p{N}]/u.test(plain)) continue;
        const markers: Element[] = [];
        const segments: { element: Element; text: string }[] = [];
        const preserved = /^(pre|pre-wrap|break-spaces)$/.test(
          view.getComputedStyle(sourceOwner).whiteSpace,
        );
        const edges = {
          before: raw.match(/^\s*/)?.[0] ?? '',
          after: raw.match(/\s*$/)?.[0] ?? '',
        };
        // NBSP and Unicode spacing remain visible even under normal white-space.
        // Keep source-owned edge indentation, but do not turn collapsible HTML
        // formatting newlines into literal lines or ask the model to reproduce it.
        const preserveEdges = preserved || /[^\S \t\r\n\f]/u.test(edges.before + edges.after);
        const literalLines = preserved && raw.includes('\n');
        const slots: { marker: number; before: string; after: string }[] = [];
        const documentStyle = isTranslationDocumentText(sourceOwner)
          ? view.getComputedStyle(sourceOwner)
          : null;
        for (const n of nodes) {
          let element = n.parentElement ?? sourceOwner;
          // Docx splits identical prose into editor runs (including after hydration).
          // Only genuinely neutral span paths may disappear. Equal typography alone
          // does not make a highlighted/padded/code/link shell interchangeable.
          if (documentStyle && !element.closest('a[href]')) {
            let neutral = true;
            for (
              let shell: Element | null = element;
              shell && shell !== sourceOwner;
              shell = shell.parentElement
            ) {
              const style = view.getComputedStyle(shell);
              const currentShell = shell;
              if (
                shell.tagName !== 'SPAN' ||
                !translationTypography.every((p) => style[p] === documentStyle[p]) ||
                !['', 'transparent', 'rgba(0, 0, 0, 0)'].includes(style.backgroundColor) ||
                [style.backgroundImage, style.boxShadow, style.textShadow, style.transform].some(
                  (value) => value && value !== 'none',
                ) ||
                (style.opacity && style.opacity !== '1') ||
                (style.verticalAlign && style.verticalAlign !== 'baseline') ||
                (style.outlineStyle && style.outlineStyle !== 'none') ||
                [
                  'paddingTop',
                  'paddingRight',
                  'paddingBottom',
                  'paddingLeft',
                  'marginTop',
                  'marginRight',
                  'marginBottom',
                  'marginLeft',
                  'borderTopWidth',
                  'borderRightWidth',
                  'borderBottomWidth',
                  'borderLeftWidth',
                ].some((p) => parseFloat(style[p as keyof CSSStyleDeclaration] as string)) ||
                ['::before', '::after'].some(
                  (pseudo) =>
                    !['', 'none', 'normal', '""'].includes(
                      view.getComputedStyle(currentShell, pseudo).content,
                    ),
                )
              ) {
                neutral = false;
                break;
              }
            }
            if (neutral) element = sourceOwner;
          }
          const last = segments[segments.length - 1];
          if (last?.element === element) last.text += n.data;
          else segments.push({ element, text: n.data });
        }
        const marked = literalLines || segments.some((s) => s.element !== sourceOwner);
        let pendingWhitespace = '';
        const text = normalize(
          (literalLines
            ? segments.flatMap((s) => s.text.split(/(?<=\n)/).map((text) => ({ ...s, text })))
            : segments
          )
            .map((s) => {
              if (literalLines && !s.text.trim()) {
                pendingWhitespace += s.text;
                return '';
              }
              const escaped = escapeTranslationText(literalLines ? s.text.trim() : s.text);
              if (!marked) return escaped;
              if (!literalLines && (s.element === sourceOwner || !s.text.trim())) return escaped;
              const id = markers.push(s.element) - 1;
              if (literalLines) {
                slots.push({
                  marker: id,
                  before: pendingWhitespace + (s.text.match(/^\s*/)?.[0] ?? ''),
                  after: s.text.match(/\s*$/)?.[0] ?? '',
                });
                pendingWhitespace = '';
              }
              return `<m${id}>${escaped}</m${id}>`;
            })
            .join(literalLines ? ' ' : ''),
        );
        const lastSlot = slots.at(-1);
        if (lastSlot) lastSlot.after += pendingWhitespace;
        if (text.length > MAX_TRANSLATION_TEXT_CHARS) {
          boundary('text-budget', sourceOwner);
          unsupported.push(rect(sourceOwner.getBoundingClientRect()));
          continue;
        }
        const lines: TranslationRect[] = [];
        for (const n of nodes) {
          const range = doc.createRange();
          range.selectNodeContents(n);
          for (const measured of range.getClientRects()) {
            const clipped = geometry.clip(
              measured,
              n,
              pageUnboundedY?.size ? { unboundedY: pageUnboundedY } : undefined,
            );
            if (clipped.kind !== 'visible') continue;
            const r = clipped.rect;
            if (r.width < 1 || r.height < 1) continue;
            const line = lines.find(
              (l) =>
                Math.abs(l.y - r.y) < 2 &&
                Math.abs(l.height - r.height) < 3 &&
                r.x <= l.x + l.width + 2 &&
                r.x + r.width >= l.x - 2,
            );
            if (line) {
              const right = Math.max(line.x + line.width, r.x + r.width);
              line.x = Math.min(line.x, r.x);
              line.width = right - line.x;
              line.height = Math.max(line.height, r.height);
            } else lines.push(r);
          }
        }
        lines.sort((a, b) => a.y - b.y || a.x - b.x);
        const revealedLines = nodes.flatMap((node) => revealed.get(node) ?? []);
        const admitted = area
          ? lines.some((r) => intersectRegions(r, area)) || revealedLines.length > 0
          : lines.length > 0;
        if (admitted) {
          if (
            budget &&
            (blocks.length >= budget.maxBlocks || totalChars + text.length > budget.maxChars)
          )
            continue;
          let key: Node =
            (runs.length > 1 && sourceOwner === owner) ||
            (sourceOwnerCounts.get(sourceOwner) ?? 0) > 1
              ? (nodes[0] ?? sourceOwner)
              : sourceOwner;
          if (seenKeys.has(key)) key = nodes[0] ?? sourceOwner;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          totalChars += text.length;
          blocks.push({
            key,
            owner: sourceOwner,
            nodes,
            text,
            plain,
            markers,
            whitespace: preserveEdges
              ? literalLines
                ? { before: '', after: '', slots }
                : edges
              : undefined,
            lines: revealedLines.length ? revealedLines : lines,
          });
        }
      }
    }
  }
  if (boundaries.has('node-budget') && area) unsupported.push(area);
  return { blocks, native, unsupported, watermarks, pinned, boundaries };
}

/** A static source-anchored translation cache with bounded full-page prefetch. */
export class TranslationDom {
  readonly entries = new Map<Node, TextEntry>();
  private readonly entriesById = new Map<string, TextEntry>();
  private readonly detachedTextCache = new Map<string, string>();
  readonly layoutErrors = new Set<string>();
  readonly layoutUnsupported = new Map<string, TranslationLayoutRejection>();
  private readonly layout: TranslationStructureLayout;
  visible: TextEntry[] = [];
  pageEntries: TextEntry[] = [];
  unsupported: TranslationRect[] = [];
  private native: TranslationNativeSurface[] = [];
  private pinned: Element[] = [];
  private watermarks: TranslationWatermark[] = [];
  area: TranslationRect | null = null;
  sequence = 0;
  private scrolling = false;
  private pageScanned = false;
  private painted = new Set<string>();
  private boundaries = new Map<DiscoveryBoundary, Set<Node>>();
  needsReconcile = false;

  constructor(
    readonly doc: Document,
    readonly view: Window,
    readonly layer: HTMLElement,
    readonly cache = new Map<Node, { text: string; translation: string }>(),
  ) {
    this.layout = new TranslationStructureLayout(doc, view, layer);
  }

  entryById(id: string): TextEntry | undefined {
    return this.entriesById.get(id);
  }

  get isPageScanned(): boolean {
    return this.pageScanned;
  }

  covers(observation: TranslationRect): boolean {
    return Boolean(this.area && !subtractRegions(observation, [this.area]).length);
  }

  invalidate(structure: boolean | readonly Node[] = true) {
    this.area = null;
    if (structure) this.layout.invalidate(Array.isArray(structure) ? structure : undefined);
  }

  scroll() {
    this.scrolling = true;
    this.invalidate(false);
    this.layout.reposition();
  }

  settle() {
    this.scrolling = false;
  }

  scanPage(maxBlocks = MAX_PREFETCH_BLOCKS, maxChars = MAX_PREFETCH_CHARS) {
    if (this.pageScanned || this.scrolling) return;
    const source = collect(this.doc, this.view, null, new Map(), { maxBlocks, maxChars });
    this.pageEntries = this.register(source.blocks);
    this.pageScanned = true;
    this.prune();
  }

  refresh(region: TranslationRect, retryIds?: ReadonlySet<string>, diffOnly = false) {
    if (diffOnly && !retryIds) {
      // Diff-only sync: keep connected unchanged translations untouched in cache and UI;
      // bump IDs on still-untranslated entries so superseded pending streams cannot collide,
      // and preserve disconnected node translations briefly so framework remounts reuse cache.
      for (const entry of this.entries.values()) {
        if (entry.translation === undefined) {
          this.entriesById.delete(entry.id);
          entry.id = `text-${++this.sequence}`;
          this.entriesById.set(entry.id, entry);
          delete entry.preview;
        }
      }
      for (const [owner, saved] of this.cache) {
        if (!owner.isConnected) {
          this.detachedTextCache.delete(saved.text);
          this.detachedTextCache.set(saved.text, saved.translation);
          while (this.detachedTextCache.size > MAX_OFFSCREEN_CACHE_ENTRIES) {
            const oldest = this.detachedTextCache.keys().next().value;
            if (oldest === undefined) break;
            this.detachedTextCache.delete(oldest);
          }
          this.cache.delete(owner);
        }
      }
      this.pageScanned = false;
      this.pageEntries = [];
      this.layoutErrors.clear();
      this.layoutUnsupported.clear();
      this.invalidate();
      return;
    }
    if (!retryIds) {
      this.pageScanned = false;
      this.pageEntries = [];
      this.cache.clear();
      this.detachedTextCache.clear();
    }
    for (const entry of this.entries.values()) {
      if (retryIds) {
        if (!retryIds.has(entry.id)) continue;
        if (!entry.lines.some((line) => intersectRegions(line, region))) continue;
      }
      this.entriesById.delete(entry.id);
      entry.id = `text-${++this.sequence}`;
      this.entriesById.set(entry.id, entry);
      entry.refreshing = true;
      delete entry.preview;
      this.cache.delete(entry.key);
    }
    this.layoutErrors.clear();
    this.invalidate();
  }

  update(area: TranslationRect, observation: TranslationRect = area) {
    if (this.scrolling) return;
    if (this.area && !subtractRegions(observation, [this.area]).length) {
      if (this.needsReconcile) this.reconcile();
      return;
    }
    this.area = area;
    const source = collect(this.doc, this.view, area, this.layout.revealed(area, new Set()));
    this.unsupported = source.unsupported;
    this.native = source.native;
    this.pinned = source.pinned;
    this.watermarks = source.watermarks;
    this.boundaries = source.boundaries;
    this.visible = this.register(source.blocks);
    for (const [owner, saved] of this.cache) {
      if (
        !owner.isConnected ||
        (this.entries.has(owner) && this.entries.get(owner)?.text !== saved.text)
      )
        this.cache.delete(owner);
    }
    this.reconcile();
  }

  private register(blocks: SourceBlock[]) {
    const byKey = new Map<Node, TextEntry>();
    for (const block of blocks) {
      let entry = this.entries.get(block.key);
      if (entry?.text !== block.text) {
        if (entry) {
          this.entriesById.delete(entry.id);
          this.layoutErrors.delete(entry.id);
          this.layoutUnsupported.delete(entry.id);
        }
        entry = {
          ...block,
          id: `text-${++this.sequence}`,
          ownerText: normalize(block.owner.textContent ?? ''),
        };
        const saved = this.cache.get(block.key);
        if (saved?.text === block.text) {
          entry.translation = saved.translation;
          this.cache.delete(block.key);
          this.cache.set(block.key, saved);
        } else {
          const reused = this.detachedTextCache.get(block.text);
          if (reused !== undefined) {
            entry.translation = reused;
            this.cache.set(block.key, { text: block.text, translation: reused });
          }
        }
      } else Object.assign(entry, block);
      this.entries.delete(block.key);
      this.entries.set(block.key, entry);
      this.entriesById.set(entry.id, entry);
      byKey.delete(block.key);
      byKey.set(block.key, entry);
    }
    return [...byKey.values()];
  }

  private isEntryLive(entry: TextEntry): boolean {
    return (
      this.entriesById.get(entry.id) === entry &&
      entry.owner.isConnected &&
      entry.nodes.every((n) => n.isConnected) &&
      normalize(entry.nodes.map((n) => n.data).join('')) === entry.plain
    );
  }

  private prune() {
    // The traversal/layout budgets bound active work. Keep visible and prefetched page
    // entries pinned, and retain up to MAX_OFFSCREEN_CACHE_ENTRIES additional offscreen items.
    const keep = new Set<Node>([
      ...this.visible.map((entry) => entry.key),
      ...this.pageEntries.map((entry) => entry.key),
    ]);
    for (const store of [this.entries, this.cache]) {
      const offscreen = [...store.keys()].filter((key) => !keep.has(key));
      for (const key of offscreen.slice(
        0,
        Math.max(0, offscreen.length - MAX_OFFSCREEN_CACHE_ENTRIES),
      )) {
        if (store === this.entries) {
          const entry = this.entries.get(key);
          if (entry) {
            this.entriesById.delete(entry.id);
            this.layoutErrors.delete(entry.id);
            this.layoutUnsupported.delete(entry.id);
          }
        }
        store.delete(key);
      }
    }
  }

  missing(
    pending?: ReadonlySet<string>,
    observation?: TranslationRect,
    includePrefetch = false,
  ): TranslationTexts['texts'] {
    let candidates = this.visible.filter(
      (entry) =>
        this.isEntryLive(entry) &&
        (entry.translation === undefined || entry.refreshing) &&
        !pending?.has(entry.id),
    );
    if (candidates.length) {
      // Partition into reading-order tiers (main content before chrome, in-lens first),
      // preserving DOM reading order within each tier so adjacent paragraphs/items in the
      // same section stay grouped in the same batch instead of zig-zagging across columns.
      const buckets: [TextEntry[], TextEntry[], TextEntry[], TextEntry[]] = [[], [], [], []];
      for (const entry of candidates) {
        const inLens = observation
          ? entry.lines.some((line) => intersectRegions(line, observation))
          : false;
        const isChrome = entry.owner.closest(CHROME_CONTAINER_SELECTOR) !== null;
        const tier = (isChrome ? 2 : 0) + (inLens ? 0 : 1);
        buckets[tier]?.push(entry);
      }
      candidates = [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
    } else if (includePrefetch && this.pageEntries.length) {
      const visibleKeys = new Set(this.visible.map((entry) => entry.key));
      const viewportHeight = this.view.innerHeight;
      const inViewportMain: TextEntry[] = [];
      const inViewportChrome: TextEntry[] = [];
      const belowMain: TextEntry[] = [];
      const belowChrome: TextEntry[] = [];
      const aboveViewport: { entry: TextEntry; y: number }[] = [];
      const livePageEntries: TextEntry[] = [];
      for (const entry of this.pageEntries) {
        if (!this.isEntryLive(entry)) continue;
        livePageEntries.push(entry);
        if (
          visibleKeys.has(entry.key) ||
          (entry.translation !== undefined && !entry.refreshing) ||
          pending?.has(entry.id)
        )
          continue;
        const box = entry.owner.getBoundingClientRect();
        const y = box.height > 0 ? box.y : (entry.lines[0]?.y ?? 0);
        const bottom = box.height > 0 ? box.bottom : y + (entry.lines[0]?.height ?? 0);
        const isChrome = entry.owner.closest(CHROME_CONTAINER_SELECTOR) !== null;
        if (y < viewportHeight && bottom > 0)
          (isChrome ? inViewportChrome : inViewportMain).push(entry);
        else if (y >= viewportHeight) (isChrome ? belowChrome : belowMain).push(entry);
        else aboveViewport.push({ entry, y });
      }
      if (livePageEntries.length !== this.pageEntries.length) this.pageEntries = livePageEntries;
      // Preserve contiguous DOM reading order for viewport & below-viewport sections so
      // neighboring paragraphs translate together; above-viewport scans nearest-first.
      aboveViewport.sort((a, b) => b.y - a.y);
      candidates = [
        ...inViewportMain,
        ...inViewportChrome,
        ...belowMain,
        ...belowChrome,
        ...aboveViewport.map((item) => item.entry),
      ];
    }

    const texts: TranslationTexts['texts'] = [];
    const maxBlocks = Math.min(MAX_TRANSLATION_TEXT_BLOCKS, TARGET_TRANSLATION_BATCH_BLOCKS);
    let size = 0;
    for (const { id, text } of candidates) {
      if (size + text.length > MAX_TRANSLATION_BATCH_CHARS) continue;
      if (texts.length > 0 && size + text.length > TARGET_TRANSLATION_BATCH_CHARS) break;
      texts.push({ id, text });
      size += text.length;
      if (texts.length === maxBlocks) break;
    }
    return texts;
  }

  /** Local, text-free attribution. A model response is not proof of visible translation. */
  report(pending: ReadonlySet<string> = new Set(), failed: ReadonlySet<string> = new Set()) {
    return {
      boundaries: Object.fromEntries(
        [...this.boundaries].map(([reason, nodes]) => [reason, nodes.size]),
      ),
      targets: this.visible.map((entry) => {
        const value = entry.refreshing
          ? (entry.preview ?? entry.translation)
          : (entry.translation ?? entry.preview);
        const state = failed.has(entry.id)
          ? 'model-failed'
          : pending.has(entry.id)
            ? 'pending'
            : this.layoutErrors.has(entry.id)
              ? 'layout-error'
              : this.layoutUnsupported.has(entry.id)
                ? 'layout-rejected'
                : value === undefined
                  ? 'untranslated'
                  : normalize(
                        translationSegments(value)
                          .map((segment) => segment.text)
                          .join(''),
                      ) === entry.plain
                    ? 'unchanged-result'
                    : this.painted.has(entry.id)
                      ? entry.translation === undefined ||
                        (entry.refreshing && entry.preview !== undefined)
                        ? 'preview'
                        : 'rendered'
                      : 'awaiting-layout';
        const reason = this.layoutUnsupported.get(entry.id);
        return reason ? { id: entry.id, state, reason } : { id: entry.id, state };
      }),
    };
  }

  accept(result: TranslationTextResult, preview = false) {
    const failed: string[] = [];
    const visibleSet = new Set(this.visible);
    const staged: {
      entry: TextEntry;
      translation: string;
      isVisible: boolean;
      previousTranslation: string | undefined;
      previousRefreshing: boolean | undefined;
      previousPreview: string | undefined;
    }[] = [];
    let visualChanged = false;
    for (const block of result.blocks) {
      const entry = this.entriesById.get(block.id);
      if (!entry || !this.isEntryLive(entry)) continue;
      try {
        validateTranslationMarkup(entry.text, block.translation);
      } catch {
        failed.push(entry.id);
        continue;
      }
      const isVisible = visibleSet.has(entry);
      if (preview) {
        if (entry.translation !== undefined && !entry.refreshing) continue;
        const previousDisplayed = entry.refreshing
          ? (entry.preview ?? entry.translation)
          : entry.preview;
        staged.push({
          entry,
          translation: block.translation,
          isVisible,
          previousTranslation: entry.translation,
          previousRefreshing: entry.refreshing,
          previousPreview: entry.preview,
        });
        entry.preview = block.translation;
        if (isVisible && previousDisplayed !== block.translation) visualChanged = true;
      } else {
        const previousDisplayed = entry.refreshing
          ? (entry.preview ?? entry.translation)
          : (entry.translation ?? entry.preview);
        staged.push({
          entry,
          translation: block.translation,
          isVisible,
          previousTranslation: entry.translation,
          previousRefreshing: entry.refreshing,
          previousPreview: entry.preview,
        });
        entry.translation = block.translation;
        delete entry.refreshing;
        delete entry.preview;
        if (
          isVisible &&
          (previousDisplayed !== block.translation ||
            this.layoutErrors.has(entry.id) ||
            (!this.painted.has(entry.id) &&
              normalize(
                translationSegments(block.translation)
                  .map((segment) => segment.text)
                  .join(''),
              ) !== entry.plain))
        ) {
          visualChanged = true;
        }
      }
    }
    if (visualChanged || this.needsReconcile) {
      this.reconcile(preview);
    } else if (!preview && staged.some((item) => item.isVisible)) {
      this.discoverRevealed();
      this.prune();
    }
    for (const item of staged) {
      if (this.layoutErrors.has(item.entry.id)) {
        if (preview) {
          if (item.previousPreview === undefined) delete item.entry.preview;
          else item.entry.preview = item.previousPreview;
        }
        if (!failed.includes(item.entry.id)) failed.push(item.entry.id);
        continue;
      }
      if (!preview) {
        this.cache.delete(item.entry.key);
        this.cache.set(item.entry.key, {
          text: item.entry.text,
          translation: item.translation,
        });
      }
    }
    for (const block of result.blocks)
      if (this.layoutErrors.has(block.id) && !failed.includes(block.id)) failed.push(block.id);
    return failed;
  }

  dispose() {
    for (const key of this.cache.keys()) if (!key.isConnected) this.cache.delete(key);
    this.entries.clear();
    this.entriesById.clear();
    this.visible = [];
    this.pageEntries = [];
    this.pageScanned = false;
    this.layout.invalidate();
  }

  clearPreview(ids: ReadonlySet<string>) {
    const visibleSet = new Set(this.visible);
    let visibleChanged = false;
    for (const entry of this.entries.values()) {
      if (entry.preview === undefined || !ids.has(entry.id)) continue;
      delete entry.preview;
      if (visibleSet.has(entry)) visibleChanged = true;
    }
    if (visibleChanged) this.reconcile();
  }

  private paint() {
    // Provider results may arrive during a gesture. Cache them immediately, but do not
    // reflow underneath the moving pointer; the settled observation paints them once.
    if (this.scrolling) {
      this.prune();
      return;
    }
    const { errors, rejections, painted } = this.layout.render(
      this.visible,
      this.watermarks,
      this.native,
      this.pinned,
    );
    this.layoutErrors.clear();
    this.layoutUnsupported.clear();
    this.painted = painted;
    for (const id of errors) this.layoutErrors.add(id);
    for (const [id, reason] of rejections) this.layoutUnsupported.set(id, reason);
  }

  private discoverRevealed() {
    // Short translations can expose source blocks that were below the original viewport.
    // Discover only text actually revealed in the bounded mirror, through the same source
    // privacy/visibility checks. The existing scheduler requests these IDs on its next pass.
    if (!this.area || this.scrolling) return;
    const known = new Set(this.visible.flatMap((entry) => entry.nodes));
    const revealed = this.layout.revealed(this.area, known);
    if (!revealed.size) return;
    const keys = new Set(this.visible.map((entry) => entry.key));
    const source = collect(this.doc, this.view, this.area, revealed);
    for (const [reason, nodes] of source.boundaries) {
      const saved = this.boundaries.get(reason) ?? new Set<Node>();
      for (const node of nodes) saved.add(node);
      this.boundaries.set(reason, saved);
    }
    const extra = source.blocks.filter(
      (block) => !keys.has(block.key) && block.nodes.some((node) => revealed.has(node)),
    );
    const remaining = Math.max(0, MAX_DISCOVERY_NODES - this.visible.length);
    if (extra.length > remaining || source.boundaries.has('node-budget')) {
      this.boundaries.set('node-budget', new Set([this.doc]));
      this.unsupported.push(this.area);
    }
    const added = this.register(extra.slice(0, remaining));
    this.visible.push(...added);
    // Cached newly exposed entries need a paint, not another provider request.
    // Yield through the existing scheduler; each pass must add new identities,
    // and both per-pass scanning and the observation's target set are bounded.
    this.needsReconcile = added.some((entry) => entry.translation !== undefined);
  }

  private reconcile(skipRevealed = false) {
    this.needsReconcile = false;
    this.paint();
    if (!skipRevealed) this.discoverRevealed();
    this.prune();
  }
}
