import { ChromeRuntimePort, type RuntimePort } from '../../platform/chrome/runtime-port';
import {
  translationProgressSchema,
  translationTextResultSchema,
  TranslationResponseError,
  MAX_TRANSLATION_CONTEXT_CHARS,
  MAX_TRANSLATION_TEXT_REQUESTS,
  type TranslationLensOptions,
  type TranslationTextResult,
} from '../../translation/region-translation';
import { TranslationLensView } from './translation-lens-view';
import { intersectRegions, type TranslationRect } from './translation-regions';
import { isIgnoredAccessibilityElement, TranslationDom } from './translation-dom';
import { collectTranslationContext } from './translation-context';
import { translationEditable } from './translation-editability';

const active = new WeakMap<Document, { sessionId: string; close(): void }>();
const retained = new WeakMap<Document, { key: string; texts: TranslationDom['cache'] }>();
const MAX_PREFETCH_BATCHES = 24;
const MAX_BATCH_CONTEXT_CHARS = 3_000;
const IGNORED_CHANGE_CONTAINERS =
  'script,style,noscript,template,pre,input,textarea,select,[hidden],[data-chatbrowserx-overlay]';
const READABLE_TEXT_PATTERN = /[\p{L}\p{N}]/u;

export function getTranslationSession(doc: Document = document): string | null {
  return active.get(doc)?.sessionId ?? null;
}

export function closeTranslationLens(
  doc: Document = document,
  options?: { retainCache?: boolean },
): void {
  active.get(doc)?.close();
  if (!options?.retainCache) retained.delete(doc);
}

/** The lens observes DOM text only. Images and other pixel content remain native and unchanged. */
export function toggleTranslationLens(
  options: TranslationLensOptions,
  doc: Document = document,
  view: Window = window,
  runtime: RuntimePort = new ChromeRuntimePort(),
): boolean {
  const previous = active.get(doc);
  if (previous) {
    previous.close();
    return false;
  }
  if (doc.hidden) return false;
  const { sessionId } = options;
  const ui = new TranslationLensView(
    doc,
    view,
    options,
    () => {
      const rect = bounds();
      if (settledIdle && !closed && !refreshing && !scrollTimer && dom.covers(rect)) return;
      scheduleRead(rect);
    },
    close,
    () => {
      void refresh();
    },
  );
  const { domLayer } = ui;
  const bounds = () => ui.bounds();
  let cache = retained.get(doc);
  if (!options.cacheKey || cache?.key !== options.cacheKey) {
    retained.delete(doc);
    cache = options.cacheKey ? { key: options.cacheKey, texts: new Map() } : undefined;
    if (cache) retained.set(doc, cache);
  }
  let textTimer = 0,
    scrollTimer = 0,
    textRequests = 0,
    requestSequence = 0,
    generation = 0,
    prefetchBatches = 0,
    refreshing = false,
    prefetchPaused = false,
    pageChanged = false,
    settledIdle = false,
    closed = false;
  let pageObserver: MutationObserver | null = null;
  const errors = new Map<string, string>();
  const textFailed = new Set<string>();
  const textSkipped = new Set<string>();
  const textPending = new Set<string>();
  const textPreviews = new Set<() => void>();
  const blockedTexts = () => new Set([...textPending, ...textFailed, ...textSkipped]);
  const dom = new TranslationDom(doc, view, domLayer, cache?.texts);
  const errorCode = (error: unknown) =>
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
      ? error.code
      : 'INVALID_RESPONSE';

  function status(value: 'waiting' | 'loading' | 'ready' | 'error') {
    const coverage = JSON.stringify(dom.report(textPending, textFailed));
    if (domLayer.dataset.translationCoverage !== coverage)
      domLayer.dataset.translationCoverage = coverage;
    const failure =
      errors.get('session') ??
      (dom.visible.some((e) => textFailed.has(e.id)) ? errors.get('text') : undefined) ??
      (dom.visible.some((e) => dom.layoutErrors.has(e.id)) ? 'text/LAYOUT_UNAVAILABLE' : undefined);
    if (failure) return ui.status('error', failure);
    const unsupported =
      value === 'ready' &&
      (dom.unsupported.some((r) => intersectRegions(r, bounds())) ||
        dom.visible.some(
          (e) =>
            dom.layoutUnsupported.has(e.id) && e.lines.some((r) => intersectRegions(r, bounds())),
        ));
    ui.status(unsupported ? 'unsupported' : value === 'error' ? 'waiting' : value);
  }
  function fail(stage: 'text' | 'session', error: unknown) {
    // An invalid/failed stream must not leave its preview visible behind an error state.
    // Error cleanup takes precedence over deferring reflow during a gesture.
    if (scrollTimer) {
      settleScroll();
      updateDom(bounds());
    }
    errors.set(stage, `${stage}/${errorCode(error)}`);
    status('error');
  }
  ui.action.onclick = () => {
    void refresh(true);
  };
  function isIgnoredChangeElement(el: Element | null): boolean {
    if (!el || el.closest(IGNORED_CHANGE_CONTAINERS) !== null || translationEditable(el))
      return true;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (isIgnoredAccessibilityElement(cur, view)) return true;
    }
    return false;
  }
  function isVisibleInViewportElement(el: Element | null): boolean {
    if (!el || !el.isConnected || isIgnoredChangeElement(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1) return false;
    if (
      rect.bottom <= 0 ||
      rect.top >= view.innerHeight ||
      rect.right <= 0 ||
      rect.left >= view.innerWidth
    )
      return false;
    for (
      let cur: Element | null = el, depth = 0;
      cur && depth < 16;
      cur = cur.parentElement, depth++
    ) {
      const style = view.getComputedStyle(cur);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.contentVisibility === 'hidden' ||
        style.opacity === '0'
      )
        return false;
    }
    return true;
  }
  function hasVisibleReadableAddedNode(node: Node, container: Element | null): boolean {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement ?? container;
      return (
        isVisibleInViewportElement(parent) && READABLE_TEXT_PATTERN.test(node.textContent ?? '')
      );
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as Element;
    if (!isVisibleInViewportElement(el)) return false;
    if (!READABLE_TEXT_PATTERN.test(el.textContent ?? '')) return false;
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let current: Node | null;
    let visited = 0;
    while ((current = walker.nextNode()) && visited++ < 64) {
      if (
        isVisibleInViewportElement(current.parentElement) &&
        READABLE_TEXT_PATTERN.test(current.textContent ?? '')
      )
        return true;
    }
    return false;
  }
  function isTrackedVisibleRemovedNode(node: Node): boolean {
    if (!dom.visible.length) return false;
    return dom.visible.some(
      (entry) =>
        entry.owner === node ||
        node.contains(entry.owner) ||
        entry.nodes.some((textNode) => textNode === node || node.contains(textNode)),
    );
  }
  function armPageObserver() {
    pageObserver?.disconnect();
    pageObserver = null;
    if (closed || pageChanged || typeof MutationObserver !== 'function') return;
    const root = doc.body ?? doc.documentElement;
    if (!root) return;
    // One-shot content watcher: surface a subtle prompt only when visible in-viewport
    // page text actually changes, ignoring hidden/offscreen/untracked background chatter.
    pageObserver = new MutationObserver((records) => {
      if (closed || pageChanged || refreshing) return;
      for (const record of records.slice(0, 32)) {
        const container =
          record.target.nodeType === Node.ELEMENT_NODE
            ? (record.target as Element)
            : record.target.parentElement;
        if (isIgnoredChangeElement(container)) continue;
        const changed =
          record.type === 'characterData'
            ? hasVisibleReadableAddedNode(record.target, container)
            : [...record.addedNodes].some((node) => hasVisibleReadableAddedNode(node, container)) ||
              [...record.removedNodes].some((node) => isTrackedVisibleRemovedNode(node));
        if (changed) {
          pageChanged = true;
          pageObserver?.disconnect();
          pageObserver = null;
          ui.setPageChanged(true);
          return;
        }
      }
    });
    pageObserver.observe(root, { childList: true, characterData: true, subtree: true });
  }
  function cancel() {
    return runtime.send({
      version: 1,
      requestId: `${sessionId}:${++requestSequence}`,
      type: 'translation.cancel',
      payload: { sessionId },
    });
  }
  async function refresh(retryOnly = false) {
    if (closed || refreshing) return;
    refreshing = true;
    settledIdle = false;
    const retryIds = retryOnly ? new Set([...textFailed, ...dom.layoutErrors]) : undefined;
    const wasPageChanged = pageChanged;
    ++generation;
    view.clearTimeout(textTimer);
    textTimer = 0;
    for (const cleanup of textPreviews) cleanup();
    textPending.clear();
    textFailed.clear();
    textSkipped.clear();
    textRequests = 0;
    prefetchBatches = 0;
    prefetchPaused = false;
    if (!retryOnly) {
      pageChanged = false;
      pageObserver?.disconnect();
      pageObserver = null;
      ui.setPageChanged(false);
    }
    errors.clear();
    settleScroll();
    const rect = bounds();
    if (retryIds) {
      dom.refresh(rect, retryIds);
      updateDom(rect);
    } else {
      // Always try viewport diff sync first (catches CSS/attribute-toggled menus/tabs too).
      // Fall back to full SWR re-translation only when the viewport has zero diff and no
      // page change was pending.
      dom.refresh(rect, undefined, true);
      updateDom(rect);
      const hasViewportDiff = dom.missing(undefined, rect, false).length > 0;
      if (!wasPageChanged && !hasViewportDiff) {
        dom.refresh(rect, undefined, false);
        updateDom(rect);
      }
    }
    status('loading');
    try {
      // Await cancellation before sending another batch with this session ID.
      const reply = await cancel();
      if (!reply.ok) throw reply.error;
    } catch (error) {
      if (!closed) fail('session', error);
    } finally {
      refreshing = false;
      if (!closed) {
        if (!retryOnly) armPageObserver();
        scheduleRead(bounds(), 0);
      }
    }
  }
  function validateCache(result: { cacheKey?: string | undefined }) {
    // Settings may change while a request is running. Never retain mixed-configuration results.
    if (cache && result.cacheKey !== cache.key) retained.delete(doc);
  }
  function scheduleRead(rect: TranslationRect, delay = 150) {
    if (closed || scrollTimer || refreshing) return;
    updateDom(rect);
    if (errors.has('session')) return status('error');
    const blocked = blockedTexts();
    const visibleMissing = dom.missing(blocked, rect, false);
    const visibleUnfinished = dom.missing(textSkipped, rect, false);
    const canPrefetch =
      !prefetchPaused && prefetchBatches < MAX_PREFETCH_BATCHES && !visibleMissing.length;
    const hasPrefetchWork =
      canPrefetch && (!dom.isPageScanned || dom.missing(blocked, rect, true).length > 0);
    if (
      !textTimer &&
      (dom.needsReconcile ||
        (textRequests < MAX_TRANSLATION_TEXT_REQUESTS &&
          (visibleMissing.length > 0 || hasPrefetchWork)))
    )
      textTimer = view.setTimeout(() => {
        textTimer = 0;
        if (dom.needsReconcile) scheduleRead(bounds(), 0);
        else void readTexts();
      }, delay);
    if (!visibleUnfinished.length && !dom.needsReconcile) {
      settledIdle =
        !hasPrefetchWork &&
        textRequests === 0 &&
        !textTimer &&
        !dom.unsupported.length &&
        !dom.layoutUnsupported.size &&
        !errors.size;
      return status('ready');
    }
    settledIdle = false;
    status(textRequests || dom.visible.some((e) => textPending.has(e.id)) ? 'loading' : 'waiting');
  }
  function redraw() {
    if (!closed) ui.redraw();
  }
  function settleScroll() {
    view.clearTimeout(scrollTimer);
    scrollTimer = 0;
    dom.settle();
  }
  function invalidate(event?: Event) {
    if (closed) return;
    settledIdle = false;
    if (
      event instanceof WheelEvent &&
      (!event.isTrusted || event.ctrlKey || event.metaKey || (!event.deltaX && !event.deltaY))
    )
      return;
    if (event?.type === 'scroll' || event?.type === 'wheel') {
      // Synchronize before the browser paints, not after the next frame's source scan.
      // Capture wheel intent before custom scrollers move their content via CSS. Those
      // gestures need the same lifecycle even when no native scroll event is dispatched.
      dom.scroll();
      view.clearTimeout(scrollTimer);
      scrollTimer = view.setTimeout(() => {
        settleScroll();
        scheduleRead(bounds(), 0);
      }, 100);
      return;
    }
    dom.invalidate();
    redraw();
  }
  function updateDom(rect: TranslationRect) {
    // Capture the entire viewport once per settled scroll so moving the blue lens
    // across the screen is pure GPU clip-path compositing with zero DOM rescans or reflows.
    dom.update({ x: 0, y: 0, width: view.innerWidth, height: view.innerHeight }, rect);
  }
  async function readTexts() {
    if (
      closed ||
      refreshing ||
      scrollTimer ||
      errors.has('session') ||
      textRequests >= MAX_TRANSLATION_TEXT_REQUESTS ||
      doc.hidden
    )
      return;
    const rect = bounds();
    updateDom(rect);
    const blocked = blockedTexts();
    let texts = dom.missing(blocked, rect, false);
    const isPrefetchBatch = texts.length === 0;
    if (isPrefetchBatch) {
      if (prefetchPaused || prefetchBatches >= MAX_PREFETCH_BATCHES) return scheduleRead(rect);
      if (!dom.isPageScanned) dom.scanPage();
      texts = dom.missing(blocked, rect, true);
    }
    if (!texts.length) return scheduleRead(rect);
    settledIdle = false;
    if (isPrefetchBatch) prefetchBatches++;
    texts.forEach(({ id }) => textPending.add(id));
    textRequests++;
    const requestGeneration = generation;
    const requestId = `${sessionId}:${++requestSequence}`;
    const ids = new Set(texts.map((text) => text.id));
    let active = true,
      previewTimer = 0;
    const seenPreviewIds = new Set<string>();
    let pendingPreview: TranslationTextResult['blocks'] = [];
    const paintPreview = () => {
      if (closed || !active || !pendingPreview.length) return;
      const blocks = pendingPreview;
      pendingPreview = [];
      updateDom(bounds());
      const failed = dom.accept({ blocks }, true);
      if (failed.length) {
        failed.forEach((id) => textFailed.add(id));
        const hasMarkupError = failed.some((id) => !dom.layoutErrors.has(id));
        const err = {
          code: hasMarkupError ? 'TRANSLATION_RESPONSE_INVALID' : 'LAYOUT_UNAVAILABLE',
        };
        if (dom.visible.some((entry) => failed.includes(entry.id))) fail('text', err);
        else errors.set('text', `text/${err.code}`);
      }
      // Stream previews may arrive incrementally or in cumulative bursts.
      // Keep the first preview immediate, then coalesce queued blocks into one trailing pass.
      previewTimer = view.setTimeout(() => {
        previewTimer = 0;
        paintPreview();
      }, 100);
    };
    const unsubscribe = runtime.subscribe?.((value) => {
      if (closed || !active) return;
      const update = translationProgressSchema.safeParse(value);
      if (
        !update.success ||
        update.data.sessionId !== sessionId ||
        update.data.requestId !== requestId
      )
        return;
      const { blocks } = update.data.result;
      if (
        blocks.some((block) => !ids.has(block.id)) ||
        new Set(blocks.map((block) => block.id)).size !== blocks.length
      )
        return;
      const fresh = blocks.filter((block) => !seenPreviewIds.has(block.id));
      if (!fresh.length) return;
      for (const block of fresh) seenPreviewIds.add(block.id);
      pendingPreview.push(...fresh);
      if (!previewTimer) paintPreview();
    });
    const cleanup = () => {
      if (!active) return;
      active = false;
      view.clearTimeout(previewTimer);
      pendingPreview = [];
      unsubscribe?.();
      dom.clearPreview(ids);
      textPreviews.delete(cleanup);
    };
    textPreviews.add(cleanup);
    try {
      scheduleRead(rect, 0);
      const batchChars = texts.reduce((sum, item) => sum + item.text.length, 0);
      const contextBudget = Math.min(
        MAX_TRANSLATION_CONTEXT_CHARS,
        MAX_BATCH_CONTEXT_CHARS,
        Math.max(800, batchChars * 2),
      );
      const response = await runtime.send({
        version: 1,
        requestId,
        type: 'translation.read',
        payload: {
          sessionId,
          texts,
          context: collectTranslationContext(
            doc,
            texts
              .map((item) => dom.entryById(item.id))
              .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
              .map((entry) => entry.nodes[0] ?? entry.owner),
            contextBudget,
          ),
        },
      });
      if (closed || requestGeneration !== generation) return;
      if (!response.ok) throw response.error;
      updateDom(bounds());
      const result = translationTextResultSchema.parse(response.data);
      const returned = new Set(result.blocks.map((block) => block.id));
      if (returned.size !== result.blocks.length || result.blocks.some((b) => !ids.has(b.id)))
        throw new TranslationResponseError();
      validateCache(result);
      const failed = dom.accept(result);
      const failedSet = new Set(failed);
      for (const id of returned) {
        if (!failedSet.has(id)) textFailed.delete(id);
      }
      // Guarantee monotonic progress: if a returned block was skipped because its DOM
      // text node disconnected or changed mid-flight, never resend that stale ID in a loop.
      for (const id of returned) {
        if (failedSet.has(id)) continue;
        const entry = dom.entryById(id);
        if (!entry || entry.translation === undefined || entry.refreshing) {
          textSkipped.add(id);
        }
      }
      if (failed.length) {
        failed.forEach((id) => textFailed.add(id));
        const hasMarkupError = failed.some((id) => !dom.layoutErrors.has(id));
        const err = {
          code: hasMarkupError ? 'TRANSLATION_RESPONSE_INVALID' : 'LAYOUT_UNAVAILABLE',
        };
        if (dom.visible.some((entry) => failed.includes(entry.id))) fail('text', err);
        else errors.set('text', `text/${err.code}`);
      }
      const missing = [...ids].filter((id) => !returned.has(id));
      if (missing.length) {
        missing.forEach((id) => textFailed.add(id));
        const err = { code: 'TRANSLATION_RESPONSE_INVALID' };
        if (dom.visible.some((entry) => missing.includes(entry.id))) fail('text', err);
        else errors.set('text', `text/${err.code}`);
      }
      if (!failed.length && !missing.length && textFailed.size === 0) {
        errors.delete('text');
      }
    } catch (error) {
      if (!closed && requestGeneration === generation) {
        ids.forEach((id) => textFailed.add(id));
        if (isPrefetchBatch) prefetchPaused = true;
        if (dom.visible.some((entry) => ids.has(entry.id))) fail('text', error);
        else errors.set('text', `text/${errorCode(error)}`);
      }
    } finally {
      cleanup();
      if (requestGeneration === generation) {
        texts.forEach(({ id }) => textPending.delete(id));
        textRequests--;
        if (!closed) scheduleRead(bounds(), 0);
      }
    }
  }
  const visibility = () => {
    if (doc.hidden) close();
  };
  function close() {
    if (closed) return;
    closed = true;
    pageObserver?.disconnect();
    pageObserver = null;
    for (const cleanup of textPreviews) cleanup();
    view.clearTimeout(textTimer);
    view.clearTimeout(scrollTimer);
    view.removeEventListener('resize', invalidate);
    view.removeEventListener('scroll', invalidate, true);
    view.removeEventListener('wheel', invalidate, true);
    view.removeEventListener('pagehide', close);
    doc.removeEventListener('visibilitychange', visibility);
    view.visualViewport?.removeEventListener('resize', invalidate);
    dom.dispose();
    ui.close();
    active.delete(doc);
    void cancel().catch(() => undefined);
  }
  view.addEventListener('resize', invalidate);
  view.addEventListener('scroll', invalidate, true);
  view.addEventListener('wheel', invalidate, { capture: true, passive: true });
  view.addEventListener('pagehide', close);
  doc.addEventListener('visibilitychange', visibility);
  view.visualViewport?.addEventListener('resize', invalidate);
  active.set(doc, { sessionId, close });
  armPageObserver();
  // Acknowledge the session before a large page's layout / source scan can delay the reply.
  redraw();
  return true;
}
