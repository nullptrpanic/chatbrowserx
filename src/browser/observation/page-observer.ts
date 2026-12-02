import type { Protocol } from 'devtools-protocol';
import type { AttachmentSource } from '../../attachments/attachment-types';
import { isAbortFailure, throwIfAborted as assertNotAborted } from '../../shared/abort';
import { fnv1a32Hex } from '../../shared/hash';
import { resolveCssContentSize, resolveCssViewport } from '../cdp-layout-metrics';
import {
  withDebuggerSignal,
  type DebuggerSession,
  type DebuggerTransport,
} from '../debugger/debugger-transport';
import type { TargetSessionRegistry } from '../debugger/target-session-registry';
import type { ReadablePageContent } from './content-extractor';
import {
  ElementRefStoreError,
  type ElementRefStore,
  type ObservedElementTarget,
} from './element-ref-store';
import { mapConcurrentOrdered } from './bounded-map';
import { prepareModelScreenshot } from './model-screenshot';
import {
  SEMANTIC_SNAPSHOT_STYLES,
  buildSemanticPageSnapshot,
  type SemanticAction,
  type SemanticPageEntry,
  type SemanticScrollMetrics,
} from './semantic-page-snapshot';

const INTERACTIVE_BUDGET = {
  elements: 240,
  targets: 120,
  characters: 32_000,
} as const;
const DEEP_INTERACTIVE_BUDGET = {
  elements: 500,
  targets: 200,
  characters: 60_000,
} as const;
const MAX_INTERACTIVE_SNAPSHOT_TABS = 50;
const MAX_SESSION_OBSERVATION_CONCURRENCY = 3;
const MAX_RESERVED_EDITABLE_TARGETS = 4;
const MAX_RESERVED_SCROLL_TARGETS = 4;
const INTERACTIVE_ENTRY_KEYS =
  'd=DOM depth(not directory level),r=role(default generic),n=name,s=state,a=extra actions(ref defaults click),f=frame,c=owner path [role,name],h=explicit logical hierarchy(level,posInSet,setSize),x=raw DOM evidence [ancestor distance,scalar attributes]; not declared hierarchy';
const MAX_CONTENT_CHARACTERS = 40_000;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

export interface PageObservationContentPort {
  readContent(tabId: number): Promise<ReadablePageContent>;
  setOverlaysHidden(tabId: number, hidden: boolean): Promise<void>;
}

export interface PageObservationResult {
  readonly tabId: number;
  readonly url: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly observation: null;
  readonly attachmentIds: readonly string[];
  readonly debuggerSession: 'none' | 'ephemeral';
  /** Internal AX-first policy signal; it is not serialized into the model-visible result. */
  readonly visualFallbackAllowed?: boolean;
  /** Internal scroll ownership, independent of the recommended initial target. */
  readonly scrollHierarchy?: PageScrollHierarchy;
  /** Internal root document version captured alongside a screenshot; never serialized to the model. */
  readonly documentEpoch?: string;
}

export interface PageScrollHierarchy {
  /** The dominant outer surface, only when its page-level ownership is known. */
  readonly root?: string;
  readonly parentByTarget: ReadonlyMap<string, string>;
}

export interface PageObserverDependencies {
  readonly sessions: Pick<TargetSessionRegistry, 'ensure'>;
  readonly transport: DebuggerTransport;
  readonly content: PageObservationContentPort;
  readonly refs: ElementRefStore;
  readonly persistScreenshot?: (
    blob: Blob,
    source: Extract<AttachmentSource, 'viewport_capture' | 'visual_fallback'>,
  ) => Promise<{ readonly id: string }>;
}

interface CompactSemanticPageEntry {
  readonly d: number;
  readonly r?: string;
  readonly n: string;
  readonly s?: readonly string[];
  readonly a?: readonly SemanticAction[];
  readonly f?: string;
  readonly ref?: string;
  readonly c?: SemanticPageEntry['context'];
  readonly h?: SemanticPageEntry['hierarchy'];
  readonly x?: SemanticPageEntry['domContext'];
}

export interface PageInspectionOptions {
  readonly since?: string;
  readonly ref?: string;
}

interface InteractiveSnapshot {
  readonly id: string;
  readonly documentEpoch: string;
  readonly elements: readonly CompactSemanticPageEntry[];
  readonly identities: readonly string[] | null;
  readonly disclosedIdentities: ReadonlySet<string>;
  readonly coverage?: InteractiveCoverage;
}

interface InteractiveCoverage {
  readonly scope: 'page';
  readonly complete: false;
  readonly moreBefore: boolean | 'unknown';
  readonly moreAfter: boolean | 'unknown';
  readonly targets: readonly string[];
  readonly primaryTarget?: string;
  readonly traversalTool: 'browser.scroll';
  readonly traversalRequiredFor: readonly [
    'whole_document',
    'all_items',
    'date_range',
    'page_summary',
  ];
  readonly contentKey: string;
}

interface ObservedInteractiveTarget extends ObservedElementTarget {
  readonly scrollMetrics?: SemanticScrollMetrics;
  /** null is a verified root; undefined means ownership could not be resolved. */
  readonly scrollParentTargetKey: string | null | undefined;
  readonly paintOrder?: number;
}

interface ObservedFrameOwner {
  readonly parentFrameTargetId: string | null;
  readonly frame: Protocol.Page.Frame;
  readonly backendNodeId: number;
}

interface FrameParent {
  readonly parentDocumentKey: string;
  readonly scrollParentTargetKey?: string;
}

function frameDocumentKey(frameTargetId: string | null, documentFrameId: string): string {
  return JSON.stringify([frameTargetId, documentFrameId]);
}

function descendantFrames(frameTree: Protocol.Page.FrameTree): readonly Protocol.Page.Frame[] {
  const frames: Protocol.Page.Frame[] = [];
  const visit = (tree: Protocol.Page.FrameTree): void => {
    for (const child of tree.childFrames ?? []) {
      frames.push(child.frame);
      visit(child);
    }
  };
  visit(frameTree);
  return frames;
}

function scrollTargetKey(
  target: Pick<
    ObservedInteractiveTarget,
    'frameTargetId' | 'documentFrameId' | 'loaderId' | 'backendNodeId'
  >,
): string {
  return JSON.stringify([
    target.frameTargetId,
    target.documentFrameId,
    target.loaderId,
    target.backendNodeId,
  ]);
}

function pageScrollHierarchy(
  documentCoverage: DocumentViewportCoverage | undefined,
  selectedTargetIndexes: readonly number[],
  targets: readonly ObservedInteractiveTarget[],
  refs: readonly string[],
): PageScrollHierarchy | undefined {
  const targetByRef = new Map<string, ObservedInteractiveTarget>();
  const refByTargetKey = new Map<string, string>();
  selectedTargetIndexes.forEach((targetIndex, index) => {
    const target = targets[targetIndex];
    const ref = refs[index];
    if (!target || !ref || target.scrollMetrics === undefined) return;
    targetByRef.set(ref, target);
    refByTargetKey.set(scrollTargetKey(target), ref);
  });

  const parentByTarget = new Map<string, string>();
  const outerTargets: InteractiveScrollTarget[] = [];
  for (const [ref, target] of targetByRef) {
    const parent =
      target.scrollParentTargetKey === 'viewport'
        ? 'viewport'
        : typeof target.scrollParentTargetKey === 'string'
          ? refByTargetKey.get(target.scrollParentTargetKey)
          : undefined;
    if (parent !== undefined) {
      parentByTarget.set(ref, parent);
    } else {
      // Unresolved owners remain candidates so they cannot falsely certify another root.
      outerTargets.push({
        ref,
        name: target.name,
        depth: 0,
        ...(target.scrollMetrics === undefined ? {} : { metrics: target.scrollMetrics }),
      });
    }
  }
  if (documentCoverage !== undefined) {
    outerTargets.push({
      ref: 'viewport',
      name: 'Document viewport',
      depth: -1,
      metrics: documentCoverage.scrollMetrics,
    });
  }
  const candidate = primaryScrollTarget(rankedScrollTargets(outerTargets));
  const root =
    candidate !== undefined &&
    (candidate === 'viewport' || targetByRef.get(candidate)?.scrollParentTargetKey === null)
      ? candidate
      : undefined;
  return root === undefined && parentByTarget.size === 0
    ? undefined
    : { ...(root === undefined ? {} : { root }), parentByTarget };
}

function compactSemanticEntry(entry: SemanticPageEntry, ref?: string): CompactSemanticPageEntry {
  const extraActions = entry.actions?.filter((action) => action !== 'click');
  return {
    d: entry.depth,
    ...(entry.role === 'generic' ? {} : { r: entry.role }),
    n: entry.name,
    ...(entry.state === undefined ? {} : { s: entry.state }),
    ...(extraActions === undefined || extraActions.length === 0 ? {} : { a: extraActions }),
    ...(entry.frame === undefined ? {} : { f: entry.frame }),
    ...(ref === undefined ? {} : { ref }),
    ...(entry.context === undefined ? {} : { c: entry.context }),
    ...(entry.hierarchy === undefined ? {} : { h: entry.hierarchy }),
    ...(entry.domContext === undefined ? {} : { x: entry.domContext }),
  };
}

function createInteractiveSnapshotId(): string {
  return `s${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

function compactEntryIdentities(
  elements: readonly CompactSemanticPageEntry[],
  nativeIdentities: readonly string[],
): readonly string[] | null {
  if (elements.length !== nativeIdentities.length) return null;
  const identities = elements.map((entry, index) =>
    entry.ref ? `ref:${entry.ref}` : `node:${nativeIdentities[index] ?? ''}`,
  );
  return identities.every((identity) => !identity.endsWith(':')) &&
    new Set(identities).size === identities.length
    ? identities
    : null;
}

interface KeyedInteractiveDelta {
  readonly unchanged?: true;
  readonly upsert?: readonly Readonly<{
    k: string;
    e: CompactSemanticPageEntry;
  }>[];
  readonly remove?: readonly string[];
}

function disclosedFullSnapshotIdentities(
  identities: readonly string[] | null,
): ReadonlySet<string> {
  if (identities === null) return new Set();
  return new Set(identities.filter((identity) => identity.startsWith('ref:')));
}

function keyedInteractiveDelta(
  previous: InteractiveSnapshot,
  current: InteractiveSnapshot,
): KeyedInteractiveDelta | null {
  if (
    previous.documentEpoch !== current.documentEpoch ||
    previous.identities === null ||
    current.identities === null
  ) {
    return null;
  }
  const previousByIdentity = new Map(
    previous.identities.map((identity, index) => [identity, previous.elements[index]]),
  );
  const currentByIdentity = new Map(
    current.identities.map((identity, index) => [identity, current.elements[index]]),
  );
  const previousRetained = previous.identities.filter((identity) =>
    currentByIdentity.has(identity),
  );
  const currentRetained = current.identities.filter((identity) => previousByIdentity.has(identity));
  if (
    previousRetained.length !== currentRetained.length ||
    previousRetained.some((identity, index) => identity !== currentRetained[index])
  ) {
    return null;
  }
  const upsert = current.identities.flatMap((identity, index) => {
    const entry = current.elements[index];
    if (!entry || JSON.stringify(previousByIdentity.get(identity)) === JSON.stringify(entry)) {
      return [];
    }
    return [{ k: identity, e: entry }];
  });
  const remove = previous.identities.filter((identity) => !currentByIdentity.has(identity));
  if (remove.some((identity) => !previous.disclosedIdentities.has(identity))) {
    return null;
  }
  const changedIdentityCount = upsert.length + remove.length;
  if (changedIdentityCount === 0) return { unchanged: true };
  return {
    ...(upsert.length === 0 ? {} : { upsert }),
    ...(remove.length === 0 ? {} : { remove }),
  };
}

/** Gives deep inspection's bounded budget to actionable entries and their nearby context first. */
function reservedEditableEntryIndexes(entries: readonly SemanticPageEntry[]): readonly number[] {
  const byTarget = new Map<number, { readonly index: number; readonly priority: number }>();
  entries.forEach((entry, index) => {
    if (!entry.actions?.includes('type') || entry.targetIndex === undefined) return;
    const priority = entry.state?.includes('focused') ? 0 : entry.inViewport === true ? 1 : 2;
    const current = byTarget.get(entry.targetIndex);
    if (!current || priority < current.priority)
      byTarget.set(entry.targetIndex, { index, priority });
  });
  return [...byTarget.values()]
    .toSorted((left, right) => left.priority - right.priority || left.index - right.index)
    .slice(0, MAX_RESERVED_EDITABLE_TARGETS)
    .map(({ index }) => index);
}

interface InteractiveRankingTarget {
  readonly paintOrder?: number;
  readonly scrollMetrics?: SemanticScrollMetrics;
}

function reservedScrollEntryIndexes(
  entries: readonly SemanticPageEntry[],
  targets: readonly InteractiveRankingTarget[],
): readonly number[] {
  const byTarget = new Map<number, { readonly index: number; readonly extent: number }>();
  entries.forEach((entry, index) => {
    if (!entry.actions?.includes('scroll') || entry.targetIndex === undefined) return;
    const metrics = targets[entry.targetIndex]?.scrollMetrics;
    const extent = metrics
      ? Math.max(0, metrics.scrollWidth - metrics.clientWidth) +
        Math.max(0, metrics.scrollHeight - metrics.clientHeight)
      : 0;
    const current = byTarget.get(entry.targetIndex);
    if (!current || extent > current.extent) byTarget.set(entry.targetIndex, { index, extent });
  });
  const viewportRank = (index: number): number =>
    entries[index]?.inViewport === true ? 0 : entries[index]?.inViewport === undefined ? 1 : 2;
  return [...byTarget.values()]
    .toSorted(
      (left, right) =>
        viewportRank(left.index) - viewportRank(right.index) ||
        right.extent - left.extent ||
        left.index - right.index,
    )
    .slice(0, MAX_RESERVED_SCROLL_TARGETS)
    .map(({ index }) => index);
}

function interactiveCandidateIndexes(
  entries: readonly SemanticPageEntry[],
  deep: boolean,
  targets: readonly InteractiveRankingTarget[],
): readonly number[] {
  const reservedEditableIndexes = new Set(reservedEditableEntryIndexes(entries));
  const reservedScrollIndexes = new Set(reservedScrollEntryIndexes(entries, targets));
  const frameRankByName = new Map<string, number>([['main', 0]]);
  for (const entry of entries) {
    const frame = entry.frame ?? 'main';
    if (!frameRankByName.has(frame)) frameRankByName.set(frame, frameRankByName.size);
  }
  const visualPriority = (left: number, right: number): number => {
    const leftEntry = entries[left];
    const rightEntry = entries[right];
    if (!leftEntry || !rightEntry) return left - right;
    const viewportRank = (entry: SemanticPageEntry): number =>
      entry.inViewport === true ? 0 : entry.inViewport === undefined ? 1 : 2;
    const viewportDifference = viewportRank(leftEntry) - viewportRank(rightEntry);
    if (viewportDifference !== 0) return viewportDifference;
    const frameDifference =
      (frameRankByName.get(leftEntry.frame ?? 'main') ?? 0) -
      (frameRankByName.get(rightEntry.frame ?? 'main') ?? 0);
    if (frameDifference !== 0) return frameDifference;
    const leftPaintOrder =
      leftEntry.targetIndex === undefined ? -1 : (targets[leftEntry.targetIndex]?.paintOrder ?? -1);
    const rightPaintOrder =
      rightEntry.targetIndex === undefined
        ? -1
        : (targets[rightEntry.targetIndex]?.paintOrder ?? -1);
    return rightPaintOrder - leftPaintOrder || left - right;
  };
  if (!deep) {
    const priority = (entry: SemanticPageEntry, index: number): number => {
      if (reservedEditableIndexes.has(index)) return -4;
      if (reservedScrollIndexes.has(index)) return -3;
      if (
        entry.inViewport &&
        entry.targetIndex !== undefined &&
        entry.actions?.some((action) => action !== 'scroll')
      ) {
        return -2;
      }
      if (
        entry.state?.some((state) =>
          ['focused', 'selected', 'checked', 'invalid'].includes(state.split('=', 1)[0] ?? ''),
        )
      ) {
        return -1;
      }
      if (entry.inViewport && entry.targetIndex !== undefined) return 0;
      if (entry.inViewport) return 1;
      return entry.targetIndex === undefined ? 3 : 2;
    };
    return entries
      .map((_entry, index) => index)
      .toSorted((left, right) => {
        const leftEntry = entries[left];
        const rightEntry = entries[right];
        if (!leftEntry || !rightEntry) return left - right;
        return (
          priority(leftEntry, left) - priority(rightEntry, right) || visualPriority(left, right)
        );
      });
  }
  const indexes: number[] = [];
  const included = new Set<number>();
  const include = (index: number): void => {
    if (index < 0 || index >= entries.length || included.has(index)) return;
    included.add(index);
    indexes.push(index);
  };
  reservedEditableIndexes.forEach(include);
  reservedScrollIndexes.forEach(include);
  entries
    .flatMap((entry, index) => (entry.targetIndex === undefined ? [] : [index]))
    .toSorted(visualPriority)
    .forEach((index) => {
      include(index - 2);
      include(index - 1);
      include(index);
      include(index + 1);
    });
  entries.forEach((_entry, index) => include(index));
  return indexes;
}

function snapshotViewportFromLayoutMetrics(
  metrics: Partial<Protocol.Page.GetLayoutMetricsResponse>,
): BuildViewport | undefined {
  const viewport =
    metrics.visualViewport ??
    metrics.layoutViewport ??
    metrics.cssVisualViewport ??
    metrics.cssLayoutViewport;
  if (!viewport) return undefined;
  const { clientWidth, clientHeight } = viewport;
  // DOMSnapshot bounds use native pixels. Chromium's legacy visual viewport mixes
  // native dimensions with CSS page offsets, so scale the CSS origin as well.
  const cssViewport = metrics.cssVisualViewport;
  const scale =
    viewport === metrics.visualViewport && cssViewport && cssViewport.clientWidth > 0
      ? clientWidth / cssViewport.clientWidth
      : 1;
  const pageX =
    cssViewport && viewport === metrics.visualViewport ? cssViewport.pageX * scale : viewport.pageX;
  const pageY =
    cssViewport && viewport === metrics.visualViewport ? cssViewport.pageY * scale : viewport.pageY;
  if (
    ![pageX, pageY, clientWidth, clientHeight].every(
      (value) => typeof value === 'number' && Number.isFinite(value),
    ) ||
    clientWidth <= 0 ||
    clientHeight <= 0
  ) {
    return undefined;
  }
  return { x: pageX, y: pageY, width: clientWidth, height: clientHeight };
}

interface BuildViewport {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface DocumentViewportCoverage {
  readonly moreBefore: boolean;
  readonly moreAfter: boolean;
  readonly scrollMetrics: SemanticScrollMetrics;
}

function documentViewportCoverage(
  metrics: Partial<Protocol.Page.GetLayoutMetricsResponse>,
): DocumentViewportCoverage | undefined {
  const viewport = resolveCssViewport(metrics);
  const content = resolveCssContentSize(metrics);
  if (!viewport || !content) return undefined;
  const values = [
    viewport.pageX,
    viewport.pageY,
    viewport.clientWidth,
    viewport.clientHeight,
    content.width,
    content.height,
  ];
  if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    return undefined;
  }
  const maxX = Math.max(0, content.width - viewport.clientWidth);
  const maxY = Math.max(0, content.height - viewport.clientHeight);
  const moreBefore = viewport.pageX > 1 || viewport.pageY > 1;
  const moreAfter = viewport.pageX < maxX - 1 || viewport.pageY < maxY - 1;
  return {
    moreBefore,
    moreAfter,
    scrollMetrics: {
      bounds: [viewport.pageX, viewport.pageY, viewport.clientWidth, viewport.clientHeight],
      clientWidth: Math.max(0, viewport.clientWidth),
      clientHeight: Math.max(0, viewport.clientHeight),
      scrollWidth: Math.max(0, content.width),
      scrollHeight: Math.max(0, content.height),
    },
  };
}

interface InteractiveScrollTarget {
  readonly ref: string;
  readonly name: string;
  readonly depth: number;
  readonly metrics?: SemanticScrollMetrics;
}

interface RankedScrollTarget extends InteractiveScrollTarget {
  readonly order: number;
  readonly span: number;
  readonly clientExtent: number;
  readonly score: number;
}

function scrollSpan(metrics: SemanticScrollMetrics | undefined): number {
  if (metrics === undefined) return 0;
  return Math.max(
    Math.max(0, metrics.scrollHeight - metrics.clientHeight),
    Math.max(0, metrics.scrollWidth - metrics.clientWidth),
  );
}

function nearIdenticalScrollGeometry(
  left: SemanticScrollMetrics | undefined,
  right: SemanticScrollMetrics | undefined,
): boolean {
  if (left?.bounds === undefined || right?.bounds === undefined) return false;
  const [leftX, leftY, leftWidth, leftHeight] = left.bounds;
  const [rightX, rightY, rightWidth, rightHeight] = right.bounds;
  const leftArea = Math.max(0, leftWidth) * Math.max(0, leftHeight);
  const rightArea = Math.max(0, rightWidth) * Math.max(0, rightHeight);
  const sharedWidth = Math.max(
    0,
    Math.min(leftX + leftWidth, rightX + rightWidth) - Math.max(leftX, rightX),
  );
  const sharedHeight = Math.max(
    0,
    Math.min(leftY + leftHeight, rightY + rightHeight) - Math.max(leftY, rightY),
  );
  const smallerArea = Math.min(leftArea, rightArea);
  if (smallerArea <= 0 || (sharedWidth * sharedHeight) / smallerArea < 0.92) return false;
  const leftSpan = scrollSpan(left);
  const rightSpan = scrollSpan(right);
  return (
    Math.min(leftSpan, rightSpan) >= 64 &&
    Math.min(leftSpan, rightSpan) / Math.max(leftSpan, rightSpan) >= 0.8
  );
}

function relatedScrollNames(left: string, right: string): boolean {
  const normalizedLeft = left.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
  const normalizedRight = right.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
  if (normalizedLeft === normalizedRight) return normalizedLeft.length > 0;
  const shorter =
    normalizedLeft.length <= normalizedRight.length ? normalizedLeft : normalizedRight;
  const longer = shorter === normalizedLeft ? normalizedRight : normalizedLeft;
  return shorter.length >= 8 && longer.includes(shorter);
}

/** Drops only a shallower duplicate of the same nested scroll surface. */
function canonicalScrollTargets(
  targets: readonly InteractiveScrollTarget[],
): readonly InteractiveScrollTarget[] {
  return targets.filter(
    (candidate) =>
      !targets.some(
        (other) =>
          other.ref !== candidate.ref &&
          other.depth > candidate.depth &&
          relatedScrollNames(candidate.name, other.name) &&
          nearIdenticalScrollGeometry(candidate.metrics, other.metrics),
      ),
  );
}

function rankedScrollTargets(
  targets: readonly InteractiveScrollTarget[],
): readonly RankedScrollTarget[] {
  return targets
    .map((target, order): RankedScrollTarget => {
      const verticalSpan = Math.max(
        0,
        (target.metrics?.scrollHeight ?? 0) - (target.metrics?.clientHeight ?? 0),
      );
      const horizontalSpan = Math.max(
        0,
        (target.metrics?.scrollWidth ?? 0) - (target.metrics?.clientWidth ?? 0),
      );
      const vertical = verticalSpan >= horizontalSpan;
      const span = vertical ? verticalSpan : horizontalSpan;
      const clientExtent = vertical
        ? (target.metrics?.clientHeight ?? 0)
        : (target.metrics?.clientWidth ?? 0);
      const crossExtent = vertical
        ? (target.metrics?.clientWidth ?? 0)
        : (target.metrics?.clientHeight ?? 0);
      return {
        ...target,
        order,
        span,
        clientExtent,
        score: span * Math.max(1, crossExtent),
      };
    })
    .toSorted((left, right) => right.score - left.score || left.order - right.order);
}

function primaryScrollTarget(targets: readonly RankedScrollTarget[]): string | undefined {
  const first = targets[0];
  if (!first) return undefined;
  if (targets.length === 1) return first.ref;
  const second = targets[1];
  if (
    first.span < Math.max(64, first.clientExtent / 2) ||
    first.score <= 0 ||
    second === undefined ||
    first.score < second.score * 2.5
  ) {
    return undefined;
  }
  return first.ref;
}

function semanticContentKey(elements: readonly CompactSemanticPageEntry[]): string {
  const value = JSON.stringify(
    elements.map((entry) => [entry.r ?? 'generic', entry.n, entry.s ?? [], entry.f ?? 'main']),
  );
  return fnv1a32Hex(value);
}

function interactiveCoverage(
  elements: readonly CompactSemanticPageEntry[],
  documentCoverage: DocumentViewportCoverage | undefined,
  elementMetrics: ReadonlyMap<string, SemanticScrollMetrics>,
): InteractiveCoverage | undefined {
  const candidates: InteractiveScrollTarget[] = [];
  const seen = new Set<string>();
  const include = (
    ref: string,
    metrics: SemanticScrollMetrics | undefined,
    name: string,
    depth: number,
  ): void => {
    if (seen.has(ref)) return;
    seen.add(ref);
    candidates.push({
      ref,
      name,
      depth,
      ...(metrics === undefined ? {} : { metrics }),
    });
  };
  if (documentCoverage !== undefined) {
    candidates.push({
      ref: 'viewport',
      name: 'Document viewport',
      depth: -1,
      metrics: documentCoverage.scrollMetrics,
    });
    seen.add('viewport');
  }
  for (const entry of elements) {
    if (entry.ref && entry.a?.includes('scroll')) {
      include(entry.ref, elementMetrics.get(entry.ref), entry.n, entry.d);
    }
  }
  const ranked = rankedScrollTargets(canonicalScrollTargets(candidates));
  if (ranked.length === 0) return undefined;
  const targets = ranked.map(({ ref }) => ref);
  const primaryTarget = primaryScrollTarget(ranked);
  return {
    scope: 'page',
    complete: false,
    moreBefore: documentCoverage?.moreBefore ?? 'unknown',
    moreAfter: documentCoverage?.moreAfter ?? 'unknown',
    targets,
    ...(primaryTarget === undefined ? {} : { primaryTarget }),
    traversalTool: 'browser.scroll',
    traversalRequiredFor: ['whole_document', 'all_items', 'date_range', 'page_summary'],
    contentKey: semanticContentKey(elements),
  };
}

function throwIfAborted(signal: AbortSignal): void {
  assertNotAborted(signal, 'Page observation was aborted.');
}

function screenshotPng(base64: string): Blob {
  if (base64.length === 0 || base64.length > Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 4) {
    throw new Error('Browser screenshot is invalid.');
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new Error('Browser screenshot is invalid.');
  }
  if (
    binary.length === 0 ||
    binary.length > MAX_SCREENSHOT_BYTES ||
    PNG_SIGNATURE.some((byte, index) => binary.charCodeAt(index) !== byte)
  ) {
    throw new Error('Browser screenshot is invalid.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: 'image/png' });
}

/** Builds lightweight content or compact native AX snapshots across flattened CDP sessions. */
export class PageObserver {
  readonly #dependencies: PageObserverDependencies;
  readonly #interactiveSnapshots = new Map<number, InteractiveSnapshot>();

  constructor(dependencies: PageObserverDependencies) {
    this.#dependencies = dependencies;
  }

  /** Drops model-visible delta bases so the next interactive inspection returns a full tree. */
  invalidateInteractiveSnapshots(): void {
    this.#interactiveSnapshots.clear();
  }

  /** Drops only one tab's interactive delta base when a tab closes or releases ownership. */
  invalidateTab(tabId: number): void {
    this.#interactiveSnapshots.delete(tabId);
  }

  async inspect(
    tabId: number,
    mode: 'content' | 'interactive' | 'interactive_deep' | 'screenshot',
    signal: AbortSignal,
    options: PageInspectionOptions = {},
  ): Promise<PageObservationResult> {
    throwIfAborted(signal);
    if (options.ref && (mode !== 'interactive_deep' || options.since)) {
      throw new Error('Scoped inspection requires interactive_deep without a delta base.');
    }
    if (mode === 'content') return this.#inspectContent(tabId, signal);
    if (mode === 'interactive' || mode === 'interactive_deep') {
      return this.#inspectInteractive(tabId, mode === 'interactive_deep', signal, options);
    }
    return this.#inspectScreenshot(tabId, signal, 'visual_fallback');
  }

  /** Captures one task-owned viewport image without changing model-vision fallback state. */
  async capture(tabId: number, signal: AbortSignal): Promise<PageObservationResult> {
    throwIfAborted(signal);
    return this.#inspectScreenshot(tabId, signal, 'viewport_capture');
  }

  async #inspectScreenshot(
    tabId: number,
    signal: AbortSignal,
    source: Extract<AttachmentSource, 'viewport_capture' | 'visual_fallback'>,
  ): Promise<PageObservationResult> {
    const persist = this.#dependencies.persistScreenshot;
    if (!persist) throw new Error('Screenshot persistence is unavailable.');
    const transport = withDebuggerSignal(this.#dependencies.transport, signal);
    const browserSession = await this.#dependencies.sessions.ensure(tabId, signal);
    throwIfAborted(signal);
    let overlayHideAttempted = false;
    try {
      overlayHideAttempted = true;
      try {
        await this.#dependencies.content.setOverlaysHidden(tabId, true);
      } catch {
        // Extension-owned visual feedback is best-effort and must not block CDP capture.
      }
      throwIfAborted(signal);
      const [metrics, captured, metadata, frameTree] = await Promise.all([
        transport.send<Protocol.Page.GetLayoutMetricsResponse>(
          browserSession.root,
          'Page.getLayoutMetrics',
        ),
        transport.send<Protocol.Page.CaptureScreenshotResponse>(
          browserSession.root,
          'Page.captureScreenshot',
          {
            format: 'png',
            fromSurface: true,
            captureBeyondViewport: false,
            optimizeForSpeed: true,
          },
        ),
        this.#pageMetadata(browserSession.root, transport),
        transport
          .send<Protocol.Page.GetFrameTreeResponse>(browserSession.root, 'Page.getFrameTree')
          .catch(() => undefined),
      ]);
      throwIfAborted(signal);
      const documentEpoch =
        typeof frameTree?.frameTree?.frame?.loaderId === 'string' &&
        frameTree.frameTree.frame.loaderId.length > 0
          ? frameTree.frameTree.frame.loaderId
          : undefined;
      const blob = screenshotPng(captured.data);
      // Input.dispatchMouseEvent consumes CSS pixels, not the deprecated device-pixel metrics.
      const viewport = resolveCssViewport(metrics);
      const viewportWidth = viewport?.clientWidth ?? Number.NaN;
      const viewportHeight = viewport?.clientHeight ?? Number.NaN;
      if (![viewportWidth, viewportHeight].every((value) => Number.isFinite(value) && value > 0)) {
        throw new Error('Screenshot viewport dimensions are unavailable.');
      }
      const prepared = await prepareModelScreenshot(blob);
      const attachment = await persist(prepared.blob, source);
      if (attachment.id.trim().length === 0 || attachment.id.length > 256) {
        throw new Error('Screenshot persistence returned an invalid reference.');
      }
      return {
        tabId,
        url: metadata.url,
        data: {
          mode: 'screenshot',
          mimeType: 'image/png',
          width: prepared.width,
          height: prepared.height,
          viewportWidth,
          viewportHeight,
          attachmentId: attachment.id,
        },
        observation: null,
        attachmentIds: [attachment.id],
        debuggerSession: 'ephemeral',
        ...(documentEpoch === undefined ? {} : { documentEpoch }),
      };
    } finally {
      if (overlayHideAttempted) {
        await this.#dependencies.content.setOverlaysHidden(tabId, false).catch(() => undefined);
      }
    }
  }

  async #inspectContent(tabId: number, signal: AbortSignal): Promise<PageObservationResult> {
    const top = await this.#dependencies.content.readContent(tabId);
    throwIfAborted(signal);
    return {
      tabId,
      url: top.url || null,
      data: {
        mode: 'content',
        title: top.title,
        url: top.url,
        text: top.text.slice(0, MAX_CONTENT_CHARACTERS),
        headings: top.headings.slice(0, 100),
        links: top.links.slice(0, 100),
        frames: [],
        truncated: top.truncated || top.text.length > MAX_CONTENT_CHARACTERS,
      },
      observation: null,
      attachmentIds: [],
      debuggerSession: 'none',
    };
  }

  async #inspectInteractive(
    tabId: number,
    deep: boolean,
    signal: AbortSignal,
    options: PageInspectionOptions,
  ): Promise<PageObservationResult> {
    const scopedRef = options.ref ? this.#dependencies.refs.resolve(options.ref, tabId) : undefined;
    const transport = withDebuggerSignal(this.#dependencies.transport, signal);
    const browserSession = await this.#dependencies.sessions.ensure(tabId, signal);
    throwIfAborted(signal);
    const targets: ObservedInteractiveTarget[] = [];
    const entries: SemanticPageEntry[] = [];
    const entryIdentities: string[] = [];
    const documentEpochParts: string[] = [];
    let hasVisualSurface = false;
    const childBySessionId = new Map(
      [...browserSession.children.values()].map((child) => [child.session.sessionId, child]),
    );
    const sessionTargets: readonly {
      session: DebuggerSession;
      frame: string;
      frameTargetId: string | null;
      parentSession?: DebuggerSession;
      parentFrameTargetId?: string | null;
    }[] = [
      { session: browserSession.root, frame: 'main', frameTargetId: null },
      ...[...browserSession.children.values()].map((child) => {
        const parentChild =
          child.parentSessionId === null ? undefined : childBySessionId.get(child.parentSessionId);
        return {
          session: child.session,
          frame: child.targetId,
          frameTargetId: child.targetId,
          ...(child.parentSessionId === null
            ? { parentSession: browserSession.root, parentFrameTargetId: null }
            : parentChild === undefined
              ? {}
              : {
                  parentSession: parentChild.session,
                  parentFrameTargetId: parentChild.targetId,
                }),
        };
      }),
    ];

    const maybeSessionObservations = await mapConcurrentOrdered(
      scopedRef
        ? sessionTargets.filter((target) => target.frameTargetId === scopedRef.frameTargetId)
        : sessionTargets,
      MAX_SESSION_OBSERVATION_CONCURRENCY,
      async (sessionTarget) => {
        throwIfAborted(signal);
        try {
          const frameTreePromise = transport.send<Protocol.Page.GetFrameTreeResponse>(
            sessionTarget.session,
            'Page.getFrameTree',
          );
          const frameOwnersPromise = frameTreePromise.then(async ({ frameTree }) => {
            const frameOwners = descendantFrames(frameTree).map((frame) => ({
              frame,
              session: sessionTarget.session,
              parentFrameTargetId: sessionTarget.frameTargetId,
            }));
            if (sessionTarget.parentSession !== undefined) {
              frameOwners.push({
                frame: frameTree.frame,
                session: sessionTarget.parentSession,
                parentFrameTargetId: sessionTarget.parentFrameTargetId ?? null,
              });
            }
            const owners = await mapConcurrentOrdered(
              frameOwners,
              MAX_SESSION_OBSERVATION_CONCURRENCY,
              async ({
                frame,
                session,
                parentFrameTargetId,
              }): Promise<ObservedFrameOwner | undefined> => {
                try {
                  const { backendNodeId } =
                    await transport.send<Protocol.DOM.GetFrameOwnerResponse>(
                      session,
                      'DOM.getFrameOwner',
                      { frameId: frame.id },
                    );
                  return Number.isInteger(backendNodeId) && backendNodeId > 0
                    ? {
                        parentFrameTargetId,
                        frame,
                        backendNodeId,
                      }
                    : undefined;
                } catch {
                  return undefined;
                }
              },
            );
            return owners.filter((owner): owner is ObservedFrameOwner => owner !== undefined);
          });
          const [tree, domSnapshot, frameTree, metrics, frameOwners] = await Promise.all([
            transport.send<Protocol.Accessibility.GetFullAXTreeResponse>(
              sessionTarget.session,
              'Accessibility.getFullAXTree',
            ),
            transport.send<Protocol.DOMSnapshot.CaptureSnapshotResponse>(
              sessionTarget.session,
              'DOMSnapshot.captureSnapshot',
              {
                computedStyles: [...SEMANTIC_SNAPSHOT_STYLES],
                includeDOMRects: true,
                includePaintOrder: true,
              },
            ),
            frameTreePromise,
            transport
              .send<Protocol.Page.GetLayoutMetricsResponse>(
                sessionTarget.session,
                'Page.getLayoutMetrics',
              )
              .catch(() => ({}) as Protocol.Page.GetLayoutMetricsResponse),
            frameOwnersPromise,
          ]);
          const loaders = this.#frameLoaders(frameTree.frameTree);
          const viewport = snapshotViewportFromLayoutMetrics(metrics);
          return {
            sessionTarget,
            loaders,
            metrics,
            viewport,
            topDocumentFrameId: frameTree.frameTree.frame.id,
            pageUrl:
              sessionTarget.frame === 'main' && frameTree.frameTree.frame.url.length > 0
                ? frameTree.frameTree.frame.url.slice(0, 4_096)
                : null,
            tree,
            domSnapshot,
            frameOwners,
          };
        } catch (error) {
          // A failing child OOPIF (for example, an ad iframe unloading mid-inspect) must not fail
          // the whole page unless it was explicitly targeted or the operation was aborted.
          if (
            signal.aborted ||
            isAbortFailure(error) ||
            sessionTarget.frameTargetId === null ||
            scopedRef?.frameTargetId === sessionTarget.frameTargetId
          ) {
            throw error;
          }
          return undefined;
        }
      },
    );
    const rawSessionObservations = maybeSessionObservations.filter(
      (item): item is NonNullable<typeof item> => item !== undefined,
    );

    if (
      scopedRef &&
      !rawSessionObservations.some(
        (item) => item.loaders.get(scopedRef.documentFrameId) === scopedRef.loaderId,
      )
    ) {
      throw new ElementRefStoreError('STALE_REF', 'The scoped element document is stale.');
    }

    const ownerBackendNodeIdsByFrame = new Map<string | null, number[]>();
    for (const { frameOwners } of rawSessionObservations) {
      for (const frameOwner of frameOwners) {
        const backendNodeIds = ownerBackendNodeIdsByFrame.get(frameOwner.parentFrameTargetId) ?? [];
        backendNodeIds.push(frameOwner.backendNodeId);
        ownerBackendNodeIdsByFrame.set(frameOwner.parentFrameTargetId, backendNodeIds);
      }
    }
    const sessionObservations = rawSessionObservations.map((observation) => ({
      ...observation,
      semantic: buildSemanticPageSnapshot({
        axNodes: observation.tree.nodes,
        domSnapshot: observation.domSnapshot,
        frame: observation.sessionTarget.frame,
        ...(observation.viewport === undefined ? {} : { viewport: observation.viewport }),
        scrollOwnerBackendNodeIds:
          ownerBackendNodeIdsByFrame.get(observation.sessionTarget.frameTargetId) ?? [],
        ...(scopedRef === undefined ? {} : { scopeBackendNodeId: scopedRef.backendNodeId }),
      }),
    }));
    if (scopedRef) {
      const currentTarget = sessionObservations[0]?.semantic.targets.find(
        (target) =>
          target.backendNodeId === scopedRef.backendNodeId &&
          target.documentFrameId === scopedRef.documentFrameId,
      );
      if (
        !currentTarget ||
        currentTarget.name !== scopedRef.name ||
        currentTarget.role !== scopedRef.role ||
        (scopedRef.semanticLocator !== undefined &&
          currentTarget.semanticLocator !== scopedRef.semanticLocator)
      ) {
        throw new ElementRefStoreError(
          'STALE_REF',
          'The scoped element identity changed. Inspect the current page again.',
        );
      }
    }
    const observationByFrame = new Map(
      sessionObservations.map((observation) => [
        observation.sessionTarget.frameTargetId,
        observation,
      ]),
    );
    const mainObservation = observationByFrame.get(null);
    const mainDocumentKey =
      mainObservation === undefined
        ? undefined
        : frameDocumentKey(null, mainObservation.topDocumentFrameId);
    const mainViewport =
      mainObservation === undefined ? undefined : documentViewportCoverage(mainObservation.metrics);
    const mainDocumentCoverage =
      mainViewport?.moreBefore || mainViewport?.moreAfter ? mainViewport : undefined;
    const frameParents = new Map<string, FrameParent>();
    for (const observation of sessionObservations) {
      for (const frameOwner of observation.frameOwners) {
        if (observation.loaders.get(frameOwner.frame.id) !== frameOwner.frame.loaderId) continue;
        const parentObservation = observationByFrame.get(frameOwner.parentFrameTargetId);
        const ownerProbe = parentObservation?.semantic.scrollOwnerProbes.find(
          ({ backendNodeId }) => backendNodeId === frameOwner.backendNodeId,
        );
        if (!parentObservation || !ownerProbe) continue;
        const parentLoaderId = parentObservation.loaders.get(ownerProbe.documentFrameId);
        if (!parentLoaderId) continue;
        frameParents.set(
          frameDocumentKey(observation.sessionTarget.frameTargetId, frameOwner.frame.id),
          {
            parentDocumentKey: frameDocumentKey(
              frameOwner.parentFrameTargetId,
              ownerProbe.documentFrameId,
            ),
            ...(ownerProbe.scrollParentBackendNodeId === undefined
              ? {}
              : {
                  scrollParentTargetKey: scrollTargetKey({
                    frameTargetId: frameOwner.parentFrameTargetId,
                    documentFrameId: ownerProbe.documentFrameId,
                    loaderId: parentLoaderId,
                    backendNodeId: ownerProbe.scrollParentBackendNodeId,
                  }),
                }),
          },
        );
      }
    }
    const frameScrollParentFor = (documentKey: string): string | null | undefined => {
      if (mainDocumentKey === undefined) return undefined;
      const seen = new Set<string>();
      let current = documentKey;
      while (current !== mainDocumentKey) {
        if (seen.has(current)) return undefined;
        seen.add(current);
        const parent = frameParents.get(current);
        if (parent === undefined) return undefined;
        if (parent.scrollParentTargetKey !== undefined) {
          return parent.scrollParentTargetKey;
        }
        current = parent.parentDocumentKey;
      }
      if (mainViewport === undefined) return undefined;
      return mainDocumentCoverage === undefined ? null : 'viewport';
    };

    for (const { sessionTarget, loaders, semantic } of sessionObservations) {
      documentEpochParts.push(
        JSON.stringify([
          sessionTarget.frame,
          [...loaders.entries()].toSorted(([left], [right]) => left.localeCompare(right)),
        ]),
      );
      hasVisualSurface ||= semantic.hasVisualSurface;
      const localTargetIndexes = new Map<number, number>();
      semantic.targets.forEach((target, localIndex) => {
        const loaderId = loaders.get(target.documentFrameId);
        if (!loaderId) return;
        const scrollParent =
          target.scrollMetrics === undefined
            ? undefined
            : target.scrollParentBackendNodeId === undefined
              ? frameScrollParentFor(
                  frameDocumentKey(sessionTarget.frameTargetId, target.documentFrameId),
                )
              : scrollTargetKey({
                  frameTargetId: sessionTarget.frameTargetId,
                  documentFrameId: target.documentFrameId,
                  loaderId,
                  backendNodeId: target.scrollParentBackendNodeId,
                });
        localTargetIndexes.set(localIndex, targets.length);
        const paintOrder = semantic.targetPaintOrders[localIndex];
        targets.push({
          frameTargetId: sessionTarget.frameTargetId,
          documentFrameId: target.documentFrameId,
          loaderId,
          backendNodeId: target.backendNodeId,
          ...(target.stateBackendNodeId === undefined
            ? {}
            : { stateBackendNodeId: target.stateBackendNodeId }),
          role: target.role,
          name: target.name,
          semanticLocator: target.semanticLocator,
          state: target.state,
          actions: target.actions,
          frame: sessionTarget.frame,
          ...(target.scrollMetrics === undefined ? {} : { scrollMetrics: target.scrollMetrics }),
          scrollParentTargetKey: scrollParent,
          ...(paintOrder === undefined ? {} : { paintOrder }),
        });
      });
      semantic.entries.forEach((entry, localIndex) => {
        entryIdentities.push(semantic.entryIdentities[localIndex] ?? '');
        if (entry.targetIndex === undefined) {
          entries.push(entry);
          return;
        }
        const targetIndex = localTargetIndexes.get(entry.targetIndex);
        if (targetIndex === undefined) {
          const { targetIndex: _targetIndex, actions: _actions, ...passive } = entry;
          void _targetIndex;
          void _actions;
          entries.push(passive);
          return;
        }
        entries.push({ ...entry, targetIndex });
      });
    }

    const originalCount = entries.length;
    const budget = deep ? DEEP_INTERACTIVE_BUDGET : INTERACTIVE_BUDGET;
    const selectedEntryIndexes: number[] = [];
    const usedTargetIndexes = new Set<number>();
    const structuralScope = sessionObservations.find((item) => item.semantic.scope)?.semantic.scope;
    let serializedCharacters =
      JSON.stringify(structuralScope ?? {}).length +
      JSON.stringify({
        mode: 'interactive',
        elements: [],
      }).length;
    for (const entryIndex of interactiveCandidateIndexes(entries, deep, targets)) {
      if (selectedEntryIndexes.length >= budget.elements) break;
      const entry = entries[entryIndex];
      if (!entry) continue;
      if (
        entry.targetIndex !== undefined &&
        !usedTargetIndexes.has(entry.targetIndex) &&
        usedTargetIndexes.size >= budget.targets
      ) {
        continue;
      }
      const entryCharacters =
        JSON.stringify(
          compactSemanticEntry(entry, entry.targetIndex === undefined ? undefined : 'e0'),
        ).length + (selectedEntryIndexes.length ? 1 : 0);
      if (serializedCharacters + entryCharacters > budget.characters) break;
      selectedEntryIndexes.push(entryIndex);
      serializedCharacters += entryCharacters;
      if (entry.targetIndex !== undefined) usedTargetIndexes.add(entry.targetIndex);
    }
    const boundedEntryIndexes = selectedEntryIndexes.toSorted((left, right) => left - right);
    const boundedEntries = boundedEntryIndexes.flatMap((index) =>
      entries[index] === undefined ? [] : [entries[index]],
    );
    const boundedIdentities = boundedEntryIndexes.flatMap((index) =>
      entries[index] === undefined ? [] : [entryIdentities[index] ?? ''],
    );
    const selectedTargetIndexes: number[] = [];
    const selectedTargets: ObservedElementTarget[] = [];
    for (const targetIndex of usedTargetIndexes) {
      const target = targets[targetIndex];
      if (!target) continue;
      selectedTargetIndexes.push(targetIndex);
      selectedTargets.push(target);
    }
    const refs = scopedRef
      ? this.#dependencies.refs.mergeSnapshot(tabId, selectedTargets)
      : this.#dependencies.refs.reconcileSnapshot(tabId, selectedTargets);
    const refByTargetIndex = new Map(
      selectedTargetIndexes.map((targetIndex, index) => [targetIndex, refs[index] ?? '']),
    );
    const scopedRefByNode = new Map(
      selectedTargets.map((target, index) => [target.backendNodeId, refs[index]]),
    );
    const elements = boundedEntries.map((entry) => {
      const ref =
        entry.targetIndex === undefined ? undefined : refByTargetIndex.get(entry.targetIndex);
      return compactSemanticEntry(entry, ref || undefined);
    });
    const visibleElements = elements.filter(
      (_entry, index) => boundedEntries[index]?.inViewport !== false,
    );
    const scrollMetricsByRef = new Map<string, SemanticScrollMetrics>();
    selectedTargetIndexes.forEach((targetIndex, index) => {
      const ref = refs[index];
      const metrics = targets[targetIndex]?.scrollMetrics;
      if (ref && metrics) scrollMetricsByRef.set(ref, metrics);
    });
    const coverage = scopedRef
      ? undefined
      : interactiveCoverage(visibleElements, mainDocumentCoverage, scrollMetricsByRef);
    const scrollHierarchy = scopedRef
      ? undefined
      : pageScrollHierarchy(mainDocumentCoverage, selectedTargetIndexes, targets, refs);
    const frameUrl = sessionObservations.find(
      ({ sessionTarget }) => sessionTarget.frame === 'main',
    )?.pageUrl;
    const pageUrl = frameUrl ?? (await this.#pageMetadata(browserSession.root, transport)).url;
    const snapshotId = createInteractiveSnapshotId();
    const truncated = boundedEntries.length < originalCount || structuralScope?.truncated === true;
    const previous = this.#interactiveSnapshots.get(tabId);
    const identities = compactEntryIdentities(elements, boundedIdentities);
    const fullDisclosedIdentities = disclosedFullSnapshotIdentities(identities);
    const current: InteractiveSnapshot = {
      id: snapshotId,
      documentEpoch: JSON.stringify(documentEpochParts),
      elements,
      identities,
      disclosedIdentities: fullDisclosedIdentities,
      ...(coverage === undefined ? {} : { coverage }),
    };
    const visualFallbackAllowed = selectedTargets.length === 0 || hasVisualSurface;
    const canReturnDelta =
      !scopedRef &&
      options.since !== undefined &&
      options.since.length > 0 &&
      previous?.id === options.since;
    if (canReturnDelta) {
      const delta = keyedInteractiveDelta(previous, current);
      if (delta !== null) {
        const deltaData = {
          mode: 'interactive',
          snapshot: snapshotId,
          base: previous.id,
          ...delta,
          ...(coverage === undefined ? {} : { coverage }),
        };
        const fullData = {
          mode: 'interactive',
          snapshot: snapshotId,
          keys: INTERACTIVE_ENTRY_KEYS,
          elements,
          ...(truncated ? { truncated: true } : {}),
          ...(coverage === undefined ? {} : { coverage }),
        };
        if (
          delta.unchanged === true ||
          JSON.stringify(deltaData).length < JSON.stringify(fullData).length
        ) {
          const currentIdentitySet = new Set(identities ?? []);
          const deltaDisclosedIdentities = new Set<string>(fullDisclosedIdentities);
          for (const identity of previous.disclosedIdentities) {
            if (currentIdentitySet.has(identity)) deltaDisclosedIdentities.add(identity);
          }
          for (const item of delta.upsert ?? []) {
            deltaDisclosedIdentities.add(item.k);
          }
          this.#rememberInteractiveSnapshot(tabId, {
            ...current,
            disclosedIdentities: deltaDisclosedIdentities,
          });
          return {
            tabId,
            url: pageUrl,
            data: deltaData,
            observation: null,
            attachmentIds: [],
            debuggerSession: 'ephemeral',
            visualFallbackAllowed,
            ...(scrollHierarchy === undefined ? {} : { scrollHierarchy }),
          };
        }
      }
    }
    if (scopedRef) this.#interactiveSnapshots.delete(tabId);
    else this.#rememberInteractiveSnapshot(tabId, current);
    return {
      tabId,
      url: pageUrl,
      data: {
        mode: 'interactive',
        snapshot: snapshotId,
        keys: INTERACTIVE_ENTRY_KEYS,
        elements,
        ...(structuralScope === undefined
          ? {}
          : {
              scope: {
                ref: options.ref,
                complete: false,
                truncated: structuralScope.truncated,
                nodes: structuralScope.nodes.map(({ backendNodeId, ...node }) => {
                  const ref = scopedRefByNode.get(backendNodeId);
                  return { ...node, ...(ref ? { ref } : {}) };
                }),
              },
            }),
        ...(truncated ? { truncated: true } : {}),
        ...(coverage === undefined ? {} : { coverage }),
      },
      observation: null,
      attachmentIds: [],
      debuggerSession: 'ephemeral',
      visualFallbackAllowed,
      ...(scrollHierarchy === undefined ? {} : { scrollHierarchy }),
    };
  }

  #rememberInteractiveSnapshot(tabId: number, snapshot: InteractiveSnapshot): void {
    this.#interactiveSnapshots.delete(tabId);
    this.#interactiveSnapshots.set(tabId, snapshot);
    if (this.#interactiveSnapshots.size <= MAX_INTERACTIVE_SNAPSHOT_TABS) return;
    const oldestTabId = this.#interactiveSnapshots.keys().next().value as number | undefined;
    if (oldestTabId !== undefined) this.#interactiveSnapshots.delete(oldestTabId);
  }

  #frameLoaders(frameTree: Protocol.Page.FrameTree): ReadonlyMap<string, string> {
    const loaders = new Map<string, string>();
    const visit = (tree: Protocol.Page.FrameTree): void => {
      loaders.set(tree.frame.id, tree.frame.loaderId);
      for (const child of tree.childFrames ?? []) visit(child);
    };
    visit(frameTree);
    return loaders;
  }

  async #pageMetadata(
    session: DebuggerSession,
    transport: DebuggerTransport,
  ): Promise<{ url: string | null; title: string }> {
    try {
      const history = await transport.send<Protocol.Page.GetNavigationHistoryResponse>(
        session,
        'Page.getNavigationHistory',
      );
      const entry = history.entries[history.currentIndex];
      return {
        url: entry?.url.slice(0, 4_096) ?? null,
        title: entry?.title.slice(0, 500) ?? '',
      };
    } catch {
      return { url: null, title: '' };
    }
  }
}
