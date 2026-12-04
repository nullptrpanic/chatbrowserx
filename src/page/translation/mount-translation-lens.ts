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
import { TranslationDom } from './translation-dom';
import { collectTranslationContext } from './translation-context';

const active = new WeakMap<Document, { sessionId: string; close(): void }>();
const retained = new WeakMap<Document, { key: string; texts: TranslationDom['cache'] }>();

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
    () => scheduleRead(bounds()),
    close,
    () => {
      void refresh();
    },
  );
  const { host, domLayer } = ui;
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
    refreshing = false,
    closed = false;
  const errors = new Map<string, string>();
  const textFailed = new Set<string>();
  const textPending = new Set<string>();
  const textPreviews = new Set<() => void>();
  const blockedTexts = () => new Set([...textPending, ...textFailed]);
  const dom = new TranslationDom(doc, view, domLayer, cache?.texts);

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
    const code =
      error &&
      typeof error === 'object' &&
      'code' in error &&
      typeof error.code === 'string' &&
      /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
        ? error.code
        : 'INVALID_RESPONSE';
    errors.set(stage, `${stage}/${code}`);
    status('error');
  }
  ui.action.onclick = () => {
    void refresh(true);
  };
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
    const retryIds = retryOnly ? new Set([...textFailed, ...dom.layoutErrors]) : undefined;
    ++generation;
    view.clearTimeout(textTimer);
    textTimer = 0;
    for (const cleanup of textPreviews) cleanup();
    textPending.clear();
    textFailed.clear();
    textRequests = 0;
    errors.clear();
    settleScroll();
    updateDom(bounds());
    dom.refresh(bounds(), retryIds);
    status('loading');
    try {
      // Await cancellation before sending another batch with this session ID.
      const reply = await cancel();
      if (!reply.ok) throw reply.error;
    } catch (error) {
      if (!closed) fail('session', error);
    } finally {
      refreshing = false;
      if (!closed) scheduleRead(bounds(), 0);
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
    if (
      !textTimer &&
      (dom.needsReconcile ||
        (textRequests < MAX_TRANSLATION_TEXT_REQUESTS && dom.missing(blockedTexts()).length))
    )
      textTimer = view.setTimeout(() => {
        textTimer = 0;
        if (dom.needsReconcile) scheduleRead(bounds(), 0);
        else void readTexts();
      }, delay);
    if (!dom.missing().length && !dom.needsReconcile) return status('ready');
    status(textRequests ? 'loading' : 'waiting');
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
    const x = Math.max(0, rect.x - 80),
      y = Math.max(0, rect.y - 80);
    dom.update(
      {
        x,
        y,
        width: Math.min(view.innerWidth, rect.x + rect.width + 80) - x,
        height: Math.min(view.innerHeight, rect.y + rect.height + 80) - y,
      },
      rect,
    );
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
    const texts = dom.missing(blockedTexts(), rect);
    if (!texts.length) return scheduleRead(rect);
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
        fail('text', {
          code: hasMarkupError ? 'TRANSLATION_RESPONSE_INVALID' : 'LAYOUT_UNAVAILABLE',
        });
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
      const contextBudget = Math.min(MAX_TRANSLATION_CONTEXT_CHARS, Math.max(800, batchChars * 2));
      const response = await runtime.send({
        version: 1,
        requestId,
        type: 'translation.read',
        payload: {
          sessionId,
          texts,
          context: collectTranslationContext(
            doc,
            dom.visible
              .filter((entry) => ids.has(entry.id))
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
      if (failed.length) {
        failed.forEach((id) => textFailed.add(id));
        const hasMarkupError = failed.some((id) => !dom.layoutErrors.has(id));
        fail('text', {
          code: hasMarkupError ? 'TRANSLATION_RESPONSE_INVALID' : 'LAYOUT_UNAVAILABLE',
        });
      }
      const missing = [...ids].filter((id) => !returned.has(id));
      if (missing.length) {
        missing.forEach((id) => textFailed.add(id));
        fail('text', { code: 'TRANSLATION_RESPONSE_INVALID' });
      }
      if (!failed.length && !missing.length && textFailed.size === 0) {
        errors.delete('text');
      }
    } catch (error) {
      if (!closed && requestGeneration === generation) {
        ids.forEach((id) => textFailed.add(id));
        fail('text', error);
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
  const changed = (event?: Event) => {
    dom.invalidate(event?.target instanceof Node ? [event.target] : undefined);
    redraw();
  };
  const motion = (event: Event) => {
    if (event.target instanceof Element && dom.motion(event.target)) redraw();
  };
  const animationEvents = [
    'transitionrun',
    'transitionend',
    'transitioncancel',
    'animationstart',
    'animationend',
    'animationcancel',
  ] as const;
  const mutations = new MutationObserver((records) => {
    const source = records.filter((r) => {
      if (r.target === host || host.contains(r.target)) return false;
      const el = r.target instanceof Element ? r.target : r.target.parentElement;
      return !el?.closest('[data-chatbrowserx-overlay]');
    });
    if (source.length && dom.mutate(source)) redraw();
  });
  mutations.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeOldValue: true,
  });
  let lastDocWidth = doc.documentElement.clientWidth;
  let lastDocHeight = doc.documentElement.clientHeight;
  const resize =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver((entries) => {
          const entry = entries[entries.length - 1];
          const width = entry?.contentRect.width ?? doc.documentElement.clientWidth;
          const height = entry?.contentRect.height ?? doc.documentElement.clientHeight;
          if (Math.abs(width - lastDocWidth) < 0.5 && Math.abs(height - lastDocHeight) < 0.5) {
            return;
          }
          lastDocWidth = width;
          lastDocHeight = height;
          changed();
        });
  resize?.observe(doc.documentElement);
  function close() {
    if (closed) return;
    closed = true;
    for (const cleanup of textPreviews) cleanup();
    view.clearTimeout(textTimer);
    view.clearTimeout(scrollTimer);
    view.removeEventListener('resize', invalidate);
    view.removeEventListener('scroll', invalidate, true);
    view.removeEventListener('wheel', invalidate, true);
    view.removeEventListener('pagehide', close);
    doc.removeEventListener('load', changed, true);
    for (const event of animationEvents) view.removeEventListener(event, motion, true);
    doc.fonts?.removeEventListener('loadingdone', changed);
    mutations.disconnect();
    resize?.disconnect();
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
  doc.addEventListener('load', changed, true);
  for (const event of animationEvents) view.addEventListener(event, motion, true);
  doc.fonts?.addEventListener('loadingdone', changed);
  doc.addEventListener('visibilitychange', visibility);
  view.visualViewport?.addEventListener('resize', invalidate);
  active.set(doc, { sessionId, close });
  // Acknowledge the session before a large page's layout / source scan can delay the reply.
  redraw();
  return true;
}
