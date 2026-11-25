import type { Protocol } from 'devtools-protocol';
import { readSelectionState } from '../selection-state';
import { SemanticSnapshotIndex } from './semantic-snapshot-index';
import { ElementRefStoreError } from './element-ref-store';

export const SEMANTIC_SNAPSHOT_STYLES = [
  'cursor',
  'display',
  'visibility',
  'pointer-events',
  'overflow-x',
  'overflow-y',
  'position',
] as const;

export type SemanticAction = 'click' | 'set_checked' | 'type' | 'select' | 'scroll';

export interface SemanticPageEntry {
  readonly depth: number;
  readonly role: string;
  readonly name: string;
  readonly targetIndex?: number;
  readonly state?: readonly string[];
  readonly actions?: readonly SemanticAction[];
  readonly frame?: string;
  /** Bounded semantic owners, outermost first; DOM depth alone is not ownership. */
  readonly context?: readonly (readonly [string, string])[];
  /** Explicit accessibility hierarchy, never inferred from DOM depth or custom attributes. */
  readonly hierarchy?: {
    readonly level?: number;
    readonly posInSet?: number;
    readonly setSize?: number;
  };
  /** Uninterpreted scalar DOM attributes and their distance from the target (0 = target). */
  readonly domContext?: readonly [number, Readonly<Record<string, string>>];
  /** Internal selection evidence only; compact model entries never serialize geometry. */
  readonly inViewport?: boolean;
}

interface InternalSemanticEntry {
  readonly identity: string;
  readonly domBackendNodeId?: number;
  readonly entry: SemanticPageEntry;
}

interface InternalSemanticTarget {
  readonly target: SemanticPageTarget;
  readonly paintOrder?: number;
}

export interface SemanticPageTarget {
  readonly backendNodeId: number;
  readonly stateBackendNodeId?: number;
  readonly documentFrameId: string;
  readonly role: string;
  readonly name: string;
  readonly semanticLocator: string;
  readonly state: readonly string[];
  readonly actions: readonly SemanticAction[];
  /** Internal ranking evidence; compact model entries never serialize geometry. */
  readonly scrollMetrics?: SemanticScrollMetrics;
  /** Internal direct ownership evidence; compact model entries never serialize DOM ancestry. */
  readonly scrollParentBackendNodeId?: number;
}

export interface SemanticScrollMetrics {
  readonly bounds?: readonly [number, number, number, number];
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
}

export interface SemanticPageSnapshot {
  readonly entries: readonly SemanticPageEntry[];
  /** Snapshot-local native identities aligned 1:1 with `entries`; never serialized to the model. */
  readonly entryIdentities: readonly string[];
  readonly targets: readonly SemanticPageTarget[];
  /** Internal top-layer ranking evidence aligned 1:1 with `targets`; never serialized to the model. */
  readonly targetPaintOrders: readonly (number | undefined)[];
  readonly hasVisualSurface: boolean;
  readonly scrollOwnerProbes: readonly SemanticScrollOwnerProbe[];
  readonly scope?: {
    readonly nodes: readonly {
      /** Internal join key; replaced with a fresh semantic ref by PageObserver. */
      readonly backendNodeId: number;
      readonly parent?: number;
      readonly tag: string;
      readonly name: string;
      readonly attributes: Readonly<Record<string, string>>;
    }[];
    readonly truncated: boolean;
  };
}

export interface SemanticScrollOwnerProbe {
  readonly backendNodeId: number;
  readonly documentFrameId: string;
  readonly scrollParentBackendNodeId?: number;
}

interface BuildSemanticPageSnapshotInput {
  readonly axNodes: readonly Protocol.Accessibility.AXNode[];
  readonly domSnapshot: Protocol.DOMSnapshot.CaptureSnapshotResponse;
  readonly frame: string;
  readonly scrollOwnerBackendNodeIds?: readonly number[];
  readonly scopeBackendNodeId?: number;
  readonly viewport?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

interface SnapshotDomNode {
  readonly backendNodeId: number;
  readonly documentFrameId: string;
  readonly nodeName: string;
  readonly ownText: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly clickable: boolean;
  readonly inputChecked: boolean;
  readonly optionSelected: boolean;
  readonly cursor: string;
  readonly position: string;
  readonly visible: boolean;
  readonly paintOrder?: number;
  readonly clipsOverflowX: boolean;
  readonly clipsOverflowY: boolean;
  readonly scrollableX: boolean;
  readonly scrollableY: boolean;
  readonly bounds?: readonly [number, number, number, number];
  readonly scrollRect?: readonly [number, number, number, number];
  readonly clientRect?: readonly [number, number, number, number];
  parent: SnapshotDomNode | null;
  readonly children: SnapshotDomNode[];
  sameTagOrdinal: number;
}

const CLICK_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'menuitem',
  'option',
  'radio',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'treeitem',
]);
const EDITABLE_ROLES = new Set(['searchbox', 'textbox']);
const OMITTED_ROLES = new Set(['inlinetextbox', 'none', 'presentation', 'rootwebarea', 'webarea']);
const UNSAFE_CLICK_NODE_NAMES = new Set(['#DOCUMENT', 'HTML', 'BODY', 'HEAD']);
const STATE_ATTRIBUTES = ['checked', 'selected', 'expanded', 'pressed', 'disabled'] as const;
const ARIA_STATE_ATTRIBUTES = [...STATE_ATTRIBUTES, 'readonly'] as const;
const MODEL_AX_STATES = new Set([
  ...STATE_ATTRIBUTES,
  'busy',
  'focused',
  'invalid',
  'readonly',
  'required',
]);
const PURE_CLASS_STATE_PATTERN =
  /^(?:(?:is|state)[-_])?(checked|selected|active|disabled)(?:$|[-_])/i;
const EXPLICIT_CLASS_STATE_PATTERN = /(?:^|[-_])(checked|selected|disabled)(?:$|[-_])/i;
const ACTIVE_CLASS_STATE_PATTERN = /(?:^|[-_])active(?:$|[-_])/i;
const SELECTABLE_ROLES = new Set(['checkbox', 'option', 'radio', 'switch']);
const SELECTABLE_CLASS_PATTERN = /(?:^|[-_])(checkbox|radio|switch)(?:$|[-_])/i;
const EXPLICIT_OPTION_CLASS_PATTERN = /(?:^|[-_])(choice|option)(?:$|[-_])/i;
const AMBIGUOUS_OPTION_CLASS_PATTERN = /(?:^|[-_])answer(?:$|[-_])/i;
const DIRECT_VISUAL_SURFACE_NODE_NAMES = new Set(['CANVAS', 'VIDEO']);
const LARGE_VISUAL_SURFACE_NODE_NAMES = new Set(['IMG', 'SVG']);
const MIN_CONTENT_IMAGE_WIDTH = 120;
const MIN_CONTENT_IMAGE_HEIGHT = 80;
const MIN_CONTENT_IMAGE_AREA = 24_000;
const MAX_SEMANTIC_LOCATOR_CHARACTERS = 2_048;
const SYNTHETIC_ACTION_WORDS = new Set([
  'add',
  'cancel',
  'close',
  'collapse',
  'compose',
  'create',
  'delete',
  'download',
  'edit',
  'expand',
  'more',
  'next',
  'open',
  'previous',
  'refresh',
  'remove',
  'save',
  'search',
  'send',
  'settings',
  'submit',
  'upload',
]);
const SYNTHETIC_TECHNICAL_WORDS = new Set([
  'btn',
  'button',
  'colorful',
  'control',
  'default',
  'icon',
  'item',
  'size',
  'toolbar',
  'trigger',
  'ui',
  'ud',
  'wrapper',
]);

function normalizedText(value: unknown, maximum = 500): string {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maximum) return normalized;
  let end = Math.max(0, maximum);
  const last = normalized.charCodeAt(end - 1);
  const next = normalized.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return normalized.slice(0, end);
}

function axText(value: Protocol.Accessibility.AXValue | undefined): string {
  return normalizedText(value?.value);
}

function axBoolean(value: Protocol.Accessibility.AXValue | undefined): boolean {
  return value?.value === true;
}

function normalizedStateValue(name: string, value: unknown): string | undefined {
  if (value === true || value === 'true' || value === 1) return name;
  if (value === false || value === 'false' || value === 0) return `${name}=false`;
  return typeof value === 'string' || typeof value === 'number'
    ? `${name}=${String(value).slice(0, 100)}`
    : undefined;
}

function axState(node: Protocol.Accessibility.AXNode): readonly string[] {
  const state: string[] = [];
  for (const property of node.properties ?? []) {
    if (!MODEL_AX_STATES.has(property.name)) continue;
    if (axBoolean(property.value)) {
      state.push(property.name);
      continue;
    }
    if (STATE_ATTRIBUTES.includes(property.name as (typeof STATE_ATTRIBUTES)[number])) {
      const value = normalizedStateValue(property.name, property.value.value);
      if (value) state.push(value);
    }
  }
  return uniqueState(state);
}

function explicitHierarchy(
  node: SnapshotDomNode | undefined,
  ax: Protocol.Accessibility.AXNode | undefined,
): SemanticPageEntry['hierarchy'] {
  const hierarchy: { level?: number; posInSet?: number; setSize?: number } = {};
  for (const [key, attribute, property] of [
    ['level', 'aria-level', 'level'],
    ['posInSet', 'aria-posinset', 'posinset'],
    ['setSize', 'aria-setsize', 'setsize'],
  ] as const) {
    const raw =
      node?.attributes.get(attribute) ??
      ax?.properties?.find((entry) => String(entry.name) === property)?.value.value;
    const value =
      typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : NaN;
    if (Number.isSafeInteger(value) && value > 0) hierarchy[key] = value;
  }
  return Object.keys(hierarchy).length ? hierarchy : undefined;
}

function scalarDomAttributes(node: SnapshotDomNode): Record<string, string> {
  return Object.fromEntries(
    [...node.attributes]
      .filter(
        ([key, value]) =>
          /^data-/.test(key) &&
          key.length <= 80 &&
          !/secret|token|password|auth|session|credential/i.test(key) &&
          /^(?:true|false|-?\d{1,9}(?:\.\d{1,6})?)$/.test(value),
      )
      .slice(0, 4),
  );
}

function rawDomContext(node: SnapshotDomNode | undefined): SemanticPageEntry['domContext'] {
  for (let distance = 0; node && distance <= 3; distance += 1) {
    const attributes = scalarDomAttributes(node);
    if (Object.keys(attributes).length) return [distance, attributes];
    if (node.scrollableX || node.scrollableY || UNSAFE_CLICK_NODE_NAMES.has(node.nodeName)) break;
    node = node.parent ?? undefined;
  }
  return undefined;
}

function uniqueState(values: readonly string[]): readonly string[] {
  const byName = new Map<string, string>();
  for (const value of values) {
    const name = value.split('=', 1)[0];
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, value);
  }
  return [...byName.values()].slice(0, 20);
}

function hasObservableSelectionState(state: readonly string[]): boolean {
  return state.some(
    (value) =>
      value === 'checked' ||
      value === 'checked=false' ||
      value === 'selected' ||
      value === 'selected=false',
  );
}

function mergedEntryName(current: string, incoming: string): string {
  if (current === incoming || current.includes(incoming)) return current;
  if (incoming.includes(current)) return incoming;
  return normalizedText(`${current} ${incoming}`);
}

function preferredEntryRole(current: string, incoming: string): string {
  const rank = (role: string): number => {
    if (role === 'statictext') return 0;
    if (role === 'generic') return 1;
    return 2;
  };
  return rank(incoming) > rank(current) ? incoming : current;
}

function compactTargetEntries(
  entries: readonly InternalSemanticEntry[],
  targets: readonly InternalSemanticTarget[],
): Pick<SemanticPageSnapshot, 'entries' | 'entryIdentities' | 'targets' | 'targetPaintOrders'> {
  const compactedEntries: InternalSemanticEntry[] = [];
  const entryIndexByTarget = new Map<number, number>();

  for (const wrapped of entries) {
    const entry = wrapped.entry;
    const targetIndex = entry.targetIndex;
    if (targetIndex === undefined) {
      compactedEntries.push(wrapped);
      continue;
    }
    const existingIndex = entryIndexByTarget.get(targetIndex);
    if (existingIndex === undefined) {
      entryIndexByTarget.set(targetIndex, compactedEntries.length);
      compactedEntries.push(wrapped);
      continue;
    }
    const existingWrapped = compactedEntries[existingIndex];
    if (!existingWrapped) continue;
    const existing = existingWrapped.entry;
    compactedEntries[existingIndex] = {
      identity: existingWrapped.identity,
      ...(existingWrapped.domBackendNodeId === undefined && wrapped.domBackendNodeId === undefined
        ? {}
        : {
            domBackendNodeId: existingWrapped.domBackendNodeId ?? wrapped.domBackendNodeId,
          }),
      entry: {
        depth: Math.min(existing.depth, entry.depth),
        role: preferredEntryRole(existing.role, entry.role),
        name: mergedEntryName(existing.name, entry.name),
        targetIndex,
        ...(existing.context === undefined && entry.context === undefined
          ? {}
          : { context: existing.context ?? entry.context }),
        ...(existing.hierarchy === undefined && entry.hierarchy === undefined
          ? {}
          : { hierarchy: existing.hierarchy ?? entry.hierarchy }),
        ...(existing.domContext === undefined && entry.domContext === undefined
          ? {}
          : { domContext: existing.domContext ?? entry.domContext }),
        ...((existing.state?.length ?? 0) + (entry.state?.length ?? 0) === 0
          ? {}
          : {
              state: uniqueState([...(existing.state ?? []), ...(entry.state ?? [])]),
            }),
        ...((existing.actions?.length ?? 0) + (entry.actions?.length ?? 0) === 0
          ? {}
          : {
              actions: [...new Set([...(existing.actions ?? []), ...(entry.actions ?? [])])],
            }),
        ...(existing.frame === undefined && entry.frame === undefined
          ? {}
          : { frame: existing.frame ?? entry.frame }),
        ...(existing.inViewport === undefined && entry.inViewport === undefined
          ? {}
          : {
              inViewport: existing.inViewport === true || entry.inViewport === true,
            }),
      },
    };
  }

  const compactedTargets = targets.map((wrapped, targetIndex) => {
    const entryIndex = entryIndexByTarget.get(targetIndex);
    const entry = entryIndex === undefined ? undefined : compactedEntries[entryIndex]?.entry;
    return entry === undefined
      ? wrapped.target
      : {
          ...wrapped.target,
          role: entry.role,
          name: entry.name,
          state: [...(entry.state ?? [])],
          actions: [...(entry.actions ?? [])],
        };
  });
  return {
    entries: compactedEntries.map((wrapped) => wrapped.entry),
    entryIdentities: compactedEntries.map((wrapped) => wrapped.identity),
    targets: compactedTargets,
    targetPaintOrders: targets.map((wrapped) => wrapped.paintOrder),
  };
}

function viewportMembership(
  node: SnapshotDomNode | undefined,
  viewport: BuildSemanticPageSnapshotInput['viewport'],
): boolean | undefined {
  if (!node?.bounds || !viewport) return undefined;
  const [x, y, width, height] = node.bounds;
  if (width <= 0 || height <= 0 || viewport.width <= 0 || viewport.height <= 0) return false;
  return (
    x + width > viewport.x &&
    y + height > viewport.y &&
    x < viewport.x + viewport.width &&
    y < viewport.y + viewport.height
  );
}

function isVisualSurface(node: SnapshotDomNode): boolean {
  if (!node.visible || node.bounds === undefined) return false;
  const [, , width, height] = node.bounds;
  if (DIRECT_VISUAL_SURFACE_NODE_NAMES.has(node.nodeName)) return width >= 8 && height >= 8;
  return LARGE_VISUAL_SURFACE_NODE_NAMES.has(node.nodeName) && width >= 240 && height >= 160;
}

function isContentImage(node: SnapshotDomNode): boolean {
  if (
    node.nodeName !== 'IMG' ||
    !node.visible ||
    node.bounds === undefined ||
    !syntheticNameText(node.attributes.get('src'), 1)
  ) {
    return false;
  }
  const [, , width, height] = node.bounds;
  return (
    width >= MIN_CONTENT_IMAGE_WIDTH &&
    height >= MIN_CONTENT_IMAGE_HEIGHT &&
    width * height >= MIN_CONTENT_IMAGE_AREA
  );
}

function rareBooleanIndexes(value: Protocol.DOMSnapshot.RareBooleanData | undefined): Set<number> {
  return new Set(value?.index ?? []);
}

function stringAt(strings: readonly string[], index: number | undefined): string {
  return index === undefined ? '' : (strings[index] ?? '');
}

function tupleBounds(value: Protocol.DOMSnapshot.Rectangle | undefined) {
  if (
    !value ||
    value.length < 4 ||
    value.slice(0, 4).some((coordinate) => !Number.isFinite(coordinate))
  ) {
    return undefined;
  }
  const [x = 0, y = 0, width = 0, height = 0] = value;
  return [x, y, width, height] as const;
}

type SnapshotBounds = readonly [number, number, number, number];

function intersectBounds(
  bounds: SnapshotBounds,
  clip: SnapshotBounds,
  clipX: boolean,
  clipY: boolean,
): SnapshotBounds | undefined {
  const left = clipX ? Math.max(bounds[0], clip[0]) : bounds[0];
  const top = clipY ? Math.max(bounds[1], clip[1]) : bounds[1];
  const right = clipX ? Math.min(bounds[0] + bounds[2], clip[0] + clip[2]) : bounds[0] + bounds[2];
  const bottom = clipY ? Math.min(bounds[1] + bounds[3], clip[1] + clip[3]) : bounds[1] + bounds[3];
  return right > left && bottom > top ? [left, top, right - left, bottom - top] : undefined;
}

function parseAttributes(
  strings: readonly string[],
  encoded: Protocol.DOMSnapshot.ArrayOfStrings | undefined,
): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  for (let index = 0; index + 1 < (encoded?.length ?? 0); index += 2) {
    const name = stringAt(strings, encoded?.[index]).toLowerCase();
    if (name) attributes.set(name, stringAt(strings, encoded?.[index + 1]));
  }
  return attributes;
}

function snapshotDomNodes(
  snapshot: Protocol.DOMSnapshot.CaptureSnapshotResponse,
): ReadonlyMap<number, SnapshotDomNode> {
  const nodesByBackendId = new Map<number, SnapshotDomNode>();
  for (const document_ of snapshot.documents) {
    const documentFrameId = stringAt(snapshot.strings, document_.frameId);
    const nodeTable = document_.nodes;
    const backendNodeIds = nodeTable.backendNodeId ?? [];
    const clickable = rareBooleanIndexes(nodeTable.isClickable);
    const inputChecked = rareBooleanIndexes(nodeTable.inputChecked);
    const optionSelected = rareBooleanIndexes(nodeTable.optionSelected);
    const layoutByNodeIndex = new Map<
      number,
      {
        readonly styles: readonly number[];
        readonly bounds?: readonly [number, number, number, number];
        readonly paintOrder?: number;
        readonly text: string;
        readonly scrollRect?: readonly [number, number, number, number];
        readonly clientRect?: readonly [number, number, number, number];
      }
    >();
    document_.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
      const bounds = tupleBounds(document_.layout.bounds[layoutIndex]);
      const paintOrder = document_.layout.paintOrders?.[layoutIndex];
      const scrollRect = tupleBounds(document_.layout.scrollRects?.[layoutIndex]);
      const clientRect = tupleBounds(document_.layout.clientRects?.[layoutIndex]);
      layoutByNodeIndex.set(nodeIndex, {
        styles: document_.layout.styles[layoutIndex] ?? [],
        text: stringAt(snapshot.strings, document_.layout.text[layoutIndex]),
        ...(bounds ? { bounds } : {}),
        ...(paintOrder === undefined ? {} : { paintOrder }),
        ...(scrollRect ? { scrollRect } : {}),
        ...(clientRect ? { clientRect } : {}),
      });
    });
    const documentNodes: SnapshotDomNode[] = [];
    for (let nodeIndex = 0; nodeIndex < backendNodeIds.length; nodeIndex += 1) {
      const backendNodeId = backendNodeIds[nodeIndex];
      if (backendNodeId === undefined || !Number.isInteger(backendNodeId)) continue;
      const layout = layoutByNodeIndex.get(nodeIndex);
      const styles = Object.fromEntries(
        SEMANTIC_SNAPSHOT_STYLES.map((property, styleIndex) => [
          property,
          stringAt(snapshot.strings, layout?.styles[styleIndex]),
        ]),
      );
      const bounds = layout?.bounds;
      const overflowX = styles['overflow-x']?.trim().toLowerCase() ?? '';
      const overflowY = styles['overflow-y']?.trim().toLowerCase() ?? '';
      const position = styles.position?.trim().toLowerCase() ?? '';
      const scrollRect = layout?.scrollRect;
      const clientRect = layout?.clientRect;
      const scrollableOverflow = (value: string): boolean =>
        value === 'auto' || value === 'scroll' || value === 'overlay' || value === 'hidden';
      const clipsOverflow = (value: string): boolean =>
        value === 'auto' ||
        value === 'scroll' ||
        value === 'overlay' ||
        value === 'hidden' ||
        value === 'clip';
      const node: SnapshotDomNode = {
        backendNodeId,
        documentFrameId,
        nodeName: stringAt(snapshot.strings, nodeTable.nodeName?.[nodeIndex]).toUpperCase(),
        ownText: normalizedText(
          layout?.text || stringAt(snapshot.strings, nodeTable.nodeValue?.[nodeIndex]),
        ),
        attributes: parseAttributes(snapshot.strings, nodeTable.attributes?.[nodeIndex]),
        clickable: clickable.has(nodeIndex),
        inputChecked: inputChecked.has(nodeIndex),
        optionSelected: optionSelected.has(nodeIndex),
        cursor: styles.cursor ?? '',
        position,
        clipsOverflowX: clipsOverflow(overflowX),
        clipsOverflowY: clipsOverflow(overflowY),
        scrollableX:
          scrollableOverflow(overflowX) &&
          scrollRect !== undefined &&
          clientRect !== undefined &&
          scrollRect[2] > clientRect[2] + 1,
        scrollableY:
          scrollableOverflow(overflowY) &&
          scrollRect !== undefined &&
          clientRect !== undefined &&
          scrollRect[3] > clientRect[3] + 1,
        visible:
          layout !== undefined &&
          (bounds === undefined || (bounds[2] > 0 && bounds[3] > 0)) &&
          styles.display !== 'none' &&
          styles.visibility !== 'hidden' &&
          styles.visibility !== 'collapse' &&
          styles['pointer-events'] !== 'none',
        ...(layout?.paintOrder === undefined ? {} : { paintOrder: layout.paintOrder }),
        ...(bounds ? { bounds } : {}),
        ...(scrollRect ? { scrollRect } : {}),
        ...(clientRect ? { clientRect } : {}),
        parent: null,
        children: [],
        sameTagOrdinal: 0,
      };
      documentNodes[nodeIndex] = node;
      nodesByBackendId.set(backendNodeId, node);
    }
    const siblingTagCounts = new WeakMap<SnapshotDomNode, Map<string, number>>();
    for (let nodeIndex = 0; nodeIndex < documentNodes.length; nodeIndex += 1) {
      const node = documentNodes[nodeIndex];
      const parentIndex = nodeTable.parentIndex?.[nodeIndex] ?? -1;
      const parent = parentIndex >= 0 ? documentNodes[parentIndex] : undefined;
      if (!node || !parent) continue;
      node.parent = parent;
      let counts = siblingTagCounts.get(parent);
      if (counts === undefined) {
        counts = new Map<string, number>();
        siblingTagCounts.set(parent, counts);
      }
      const ordinal = counts.get(node.nodeName) ?? 0;
      node.sameTagOrdinal = ordinal;
      counts.set(node.nodeName, ordinal + 1);
      parent.children.push(node);
    }
  }
  return nodesByBackendId;
}

function scrollMetricsFor(node: SnapshotDomNode): SemanticScrollMetrics | undefined {
  if (
    (!node.scrollableX && !node.scrollableY) ||
    node.scrollRect === undefined ||
    node.clientRect === undefined
  ) {
    return undefined;
  }
  return {
    ...(node.bounds === undefined ? {} : { bounds: node.bounds }),
    clientWidth: Math.max(0, node.clientRect[2]),
    clientHeight: Math.max(0, node.clientRect[3]),
    scrollWidth: Math.max(0, node.scrollRect[2]),
    scrollHeight: Math.max(0, node.scrollRect[3]),
  };
}

function nearestScrollableAncestorBackendNodeId(node: SnapshotDomNode): number | undefined {
  let current = node.parent;
  while (current) {
    if (scrollMetricsFor(current) !== undefined) return current.backendNodeId;
    current = current.parent;
  }
  return undefined;
}

function domNodesAreRelated(left: SnapshotDomNode, right: SnapshotDomNode): boolean {
  const reaches = (start: SnapshotDomNode, expected: SnapshotDomNode): boolean => {
    let current: SnapshotDomNode | null = start;
    while (current) {
      if (current === expected) return true;
      current = current.parent;
    }
    return false;
  };
  return reaches(left, right) || reaches(right, left);
}

function clippedPaintBounds(
  node: SnapshotDomNode,
  viewport: NonNullable<BuildSemanticPageSnapshotInput['viewport']>,
): SnapshotBounds | undefined {
  let clipped = node.bounds;
  if (!clipped) return undefined;
  clipped = intersectBounds(
    clipped,
    [viewport.x, viewport.y, viewport.width, viewport.height],
    true,
    true,
  );
  if (node.position === 'fixed') return clipped;
  let skipNonPositioned = node.position === 'absolute';
  let ancestor = node.parent;
  while (clipped && ancestor) {
    const ancestorPositioned = ancestor.position !== '' && ancestor.position !== 'static';
    if (!skipNonPositioned || ancestorPositioned) {
      if (ancestor.clipsOverflowX || ancestor.clipsOverflowY) {
        const clip = ancestor.clientRect ?? ancestor.bounds;
        if (clip) {
          clipped = intersectBounds(
            clipped,
            clip,
            ancestor.clipsOverflowX,
            ancestor.clipsOverflowY,
          );
        }
      }
      if (ancestor.position === 'fixed') break;
      skipNonPositioned = ancestor.position === 'absolute';
    }
    ancestor = ancestor.parent;
  }
  return clipped;
}

function fullyCoveredByHigherLayer(
  target: SnapshotDomNode,
  candidates: Iterable<SnapshotDomNode>,
  viewport: BuildSemanticPageSnapshotInput['viewport'],
  clippedBoundsCache: Map<SnapshotDomNode, SnapshotBounds | undefined>,
): boolean {
  const targetPaintOrder = target.paintOrder;
  if (targetPaintOrder === undefined || !viewport) return false;
  const boundsFor = (node: SnapshotDomNode): SnapshotBounds | undefined => {
    if (clippedBoundsCache.has(node)) return clippedBoundsCache.get(node);
    const bounds = clippedPaintBounds(node, viewport);
    clippedBoundsCache.set(node, bounds);
    return bounds;
  };
  const bounds = boundsFor(target);
  if (!bounds) return false;
  const [left, top, width, height] = bounds;
  const right = left + width;
  const bottom = top + height;

  const points = [
    [0.5, 0.5],
    [0.25, 0.5],
    [0.75, 0.5],
    [0.5, 0.25],
    [0.5, 0.75],
    [0.15, 0.15],
    [0.85, 0.15],
    [0.15, 0.85],
    [0.85, 0.85],
  ].map(([xRatio = 0, yRatio = 0]) => ({
    x: left + (right - left) * xRatio,
    y: top + (bottom - top) * yRatio,
  }));
  const coveringNodes = [...candidates].filter(
    (candidate) =>
      candidate !== target &&
      candidate.documentFrameId === target.documentFrameId &&
      candidate.visible &&
      candidate.bounds !== undefined &&
      candidate.paintOrder !== undefined &&
      candidate.paintOrder > targetPaintOrder &&
      !domNodesAreRelated(target, candidate),
  );
  return (
    coveringNodes.length > 0 &&
    points.every(({ x, y }) =>
      coveringNodes.some((candidate) => {
        const candidateBounds = boundsFor(candidate);
        return (
          candidateBounds !== undefined &&
          x >= candidateBounds[0] &&
          x <= candidateBounds[0] + candidateBounds[2] &&
          y >= candidateBounds[1] &&
          y <= candidateBounds[1] + candidateBounds[3]
        );
      }),
    )
  );
}

interface SiblingTokenStats {
  totalCount: number;
  inactiveCount: number;
  activeCount: number;
  explicitSelectedCount: number;
}

const structuralTokensCache = new WeakMap<SnapshotDomNode, readonly string[]>();
const parentSiblingStatsCache = new WeakMap<SnapshotDomNode, Map<string, SiblingTokenStats>>();
const domSemanticPathCache = new WeakMap<SnapshotDomNode, readonly unknown[]>();

function structuralClassTokens(node: SnapshotDomNode): readonly string[] {
  const cached = structuralTokensCache.get(node);
  if (cached !== undefined) return cached;
  const tokens = (node.attributes.get('class') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => !PURE_CLASS_STATE_PATTERN.test(token));
  structuralTokensCache.set(node, tokens);
  return tokens;
}

function parentSiblingStats(parent: SnapshotDomNode): Map<string, SiblingTokenStats> {
  const cached = parentSiblingStatsCache.get(parent);
  if (cached !== undefined) return cached;
  const stats = new Map<string, SiblingTokenStats>();
  for (const child of parent.children) {
    const classTokens = (child.attributes.get('class') ?? '').split(/\s+/).filter(Boolean);
    const hasActiveClass = classTokens.some((token) => ACTIVE_CLASS_STATE_PATTERN.test(token));
    const hasExplicitSelection = classTokens.some((token) => {
      const explicit = EXPLICIT_CLASS_STATE_PATTERN.exec(token)?.[1]?.toLowerCase();
      return explicit === 'active' || explicit === 'checked' || explicit === 'selected';
    });
    const structural = new Set(structuralClassTokens(child));
    for (const token of structural) {
      const key = `${child.nodeName}\u001f${token}`;
      let entry = stats.get(key);
      if (entry === undefined) {
        entry = { totalCount: 0, inactiveCount: 0, activeCount: 0, explicitSelectedCount: 0 };
        stats.set(key, entry);
      }
      entry.totalCount += 1;
      if (hasActiveClass) entry.activeCount += 1;
      else entry.inactiveCount += 1;
      if (hasExplicitSelection) entry.explicitSelectedCount += 1;
    }
  }
  parentSiblingStatsCache.set(parent, stats);
  return stats;
}

function classState(node: SnapshotDomNode): readonly string[] {
  const tokens = (node.attributes.get('class') ?? '').split(/\s+/).filter(Boolean);
  const result: string[] = [];
  for (const token of tokens) {
    const explicit = EXPLICIT_CLASS_STATE_PATTERN.exec(token)?.[1]?.toLowerCase();
    if (explicit) result.push(explicit);
  }
  if (!tokens.some((token) => ACTIVE_CLASS_STATE_PATTERN.test(token))) return uniqueState(result);

  const structural = structuralClassTokens(node);
  if (structural.length === 0 || !node.parent) return uniqueState(result);
  const stats = parentSiblingStats(node.parent);
  const hasInactiveSibling = structural.some(
    (token) => (stats.get(`${node.nodeName}\u001f${token}`)?.inactiveCount ?? 0) > 0,
  );
  if (hasInactiveSibling) result.push('active');
  return result;
}

function dataState(node: SnapshotDomNode): readonly string[] {
  const state: string[] = [];
  const booleanAttributes = [
    ['data-checked', 'checked'],
    ['data-selected', 'selected'],
    ['data-disabled', 'disabled'],
  ] as const;
  for (const [attribute, name] of booleanAttributes) {
    const value = node.attributes.get(attribute);
    if (value === undefined) continue;
    const normalized = normalizedStateValue(name, value === '' ? true : value.toLowerCase());
    if (normalized) state.push(normalized);
  }
  switch (node.attributes.get('data-state')?.trim().toLowerCase()) {
    case 'checked':
    case 'on':
      state.push('checked');
      break;
    case 'unchecked':
    case 'off':
      state.push('checked=false');
      break;
    case 'selected':
      state.push('selected');
      break;
    case 'unselected':
      state.push('selected=false');
      break;
    case 'disabled':
      state.push('disabled');
      break;
    case 'open':
      state.push('expanded');
      break;
    case 'closed':
      state.push('expanded=false');
      break;
  }
  return uniqueState(state);
}

function hasSiblingSelectionEvidence(
  node: SnapshotDomNode,
  structural: readonly string[],
): boolean {
  if (!node.parent || structural.length === 0) return false;
  const stats = parentSiblingStats(node.parent);
  return structural.some((token) => {
    const entry = stats.get(`${node.nodeName}\u001f${token}`);
    if (entry === undefined) return false;
    return entry.explicitSelectedCount > 0 || (entry.activeCount > 0 && entry.inactiveCount > 0);
  });
}

function selectableRole(node: SnapshotDomNode): string | undefined {
  const explicitRole = normalizedText(node.attributes.get('role')).toLowerCase();
  if (SELECTABLE_ROLES.has(explicitRole)) return explicitRole;
  if (node.nodeName === 'INPUT') {
    const type = normalizedText(node.attributes.get('type')).toLowerCase();
    if (type === 'checkbox' || type === 'radio') return type;
  }
  for (const token of (node.attributes.get('class') ?? '').split(/\s+/)) {
    if (token.toLowerCase().includes('group')) continue;
    const role = SELECTABLE_CLASS_PATTERN.exec(token)?.[1]?.toLowerCase();
    if (role) return role;
  }
  const structural = structuralClassTokens(node);
  const stats = node.parent ? parentSiblingStats(node.parent) : undefined;
  const hasSimilarSibling =
    stats !== undefined &&
    structural.some((token) => (stats.get(`${node.nodeName}\u001f${token}`)?.totalCount ?? 0) > 1);
  if (
    node.parent &&
    hasSimilarSibling &&
    (structural.some((token) => EXPLICIT_OPTION_CLASS_PATTERN.test(token)) ||
      (structural.some((token) => AMBIGUOUS_OPTION_CLASS_PATTERN.test(token)) &&
        hasSiblingSelectionEvidence(node, structural)))
  ) {
    return 'option';
  }
  return undefined;
}

function boundedDescendants(start: SnapshotDomNode): readonly SnapshotDomNode[] {
  const result: SnapshotDomNode[] = [];
  const queue = [...start.children];
  while (queue.length > 0 && result.length < 100) {
    const current = queue.shift();
    if (!current) continue;
    result.push(current);
    queue.push(...current.children);
  }
  return result;
}

function associatedSelectableControl(
  target: SnapshotDomNode,
  index: SemanticSnapshotIndex<SnapshotDomNode>,
): { readonly node: SnapshotDomNode; readonly role: string } | undefined {
  const directRole = selectableRole(target);
  if (directRole) return { node: target, role: directRole };

  let current: SnapshotDomNode | null = target;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const role = selectableRole(current);
    if (role) return { node: current, role };
    if (current.nodeName === 'LABEL') {
      const controlId = current.attributes.get('for');
      if (controlId) {
        const candidate = index.findByDomId(current.documentFrameId, controlId);
        if (candidate) {
          const candidateRole = selectableRole(candidate);
          if (candidateRole) return { node: candidate, role: candidateRole };
        }
      }
      for (const candidate of boundedDescendants(current)) {
        const candidateRole = selectableRole(candidate);
        if (candidateRole) return { node: candidate, role: candidateRole };
      }
    }
    current = current.parent;
  }

  for (const candidate of boundedDescendants(target)) {
    const role = selectableRole(candidate);
    if (role) return { node: candidate, role };
  }
  return undefined;
}

function domState(node: SnapshotDomNode, role?: string): readonly string[] {
  const state: string[] = [];
  const inputType = normalizedText(node.attributes.get('type')).toLowerCase();
  if (node.nodeName === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio')) {
    state.push(node.inputChecked ? 'checked' : 'checked=false');
  } else if (node.inputChecked) {
    state.push('checked');
  }
  if (node.nodeName === 'OPTION') {
    state.push(node.optionSelected ? 'selected' : 'selected=false');
  } else if (node.optionSelected) {
    state.push('selected');
  }
  if (node.attributes.has('disabled')) state.push('disabled');
  if (node.attributes.has('readonly')) state.push('readonly');
  for (const name of ARIA_STATE_ATTRIBUTES) {
    const value = node.attributes.get(`aria-${name}`);
    if (value === undefined) continue;
    const normalized = normalizedStateValue(name, value.toLowerCase());
    if (normalized) state.push(normalized);
  }
  state.push(...dataState(node));
  state.push(...classState(node));
  const normalized = uniqueState(state);
  if (role === 'option') {
    const direct = readSelectionState(normalized);
    const selected = direct ?? normalized.includes('active');
    const remaining = normalized.filter(
      (value) =>
        !['active', 'checked', 'checked=false', 'selected', 'selected=false'].includes(value),
    );
    return uniqueState([selected ? 'selected' : 'selected=false', ...remaining]);
  }
  if (role === 'checkbox' || role === 'radio' || role === 'switch') {
    const checked = readSelectionState(normalized) ?? false;
    const remaining = normalized.filter(
      (value) =>
        !['active', 'checked', 'checked=false', 'selected', 'selected=false'].includes(value),
    );
    return uniqueState([checked ? 'checked' : 'checked=false', ...remaining]);
  }
  return normalized;
}

function hasAxBoolean(node: Protocol.Accessibility.AXNode, name: string): boolean {
  return (node.properties ?? []).some(
    (property) => property.name === name && axBoolean(property.value),
  );
}

function hasAxEditable(node: Protocol.Accessibility.AXNode): boolean {
  return (node.properties ?? []).some((property) => {
    if (property.name !== 'editable') return false;
    const value = property.value?.value;
    return value === true || value === 'plaintext' || value === 'richtext';
  });
}

function actionsFor(
  node: Protocol.Accessibility.AXNode,
  role: string,
  domNode: SnapshotDomNode | undefined,
): readonly SemanticAction[] {
  const actions: SemanticAction[] = [];
  if (CLICK_ROLES.has(role) || hasAxBoolean(node, 'focusable')) actions.push('click');
  if (EDITABLE_ROLES.has(role) || hasAxEditable(node)) {
    if (!actions.includes('click')) actions.push('click');
    actions.push('type');
  }
  if (domNode?.nodeName === 'SELECT') actions.push('select');
  return actions;
}

function safePointerTarget(start: SnapshotDomNode): SnapshotDomNode | undefined {
  if (!start.visible || UNSAFE_CLICK_NODE_NAMES.has(start.nodeName)) return undefined;
  if (inherentlyClickableDomNode(start)) return start;
  let pointerTarget: SnapshotDomNode | undefined;
  let current: SnapshotDomNode | null = start;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (!current.visible || UNSAFE_CLICK_NODE_NAMES.has(current.nodeName)) break;
    const declaredRole = normalizedText(current.attributes.get('role'), 100).toLowerCase();
    const explicitAction = CLICK_ROLES.has(declaredRole) || current.cursor === 'pointer';
    if (current.clickable && (current === start || explicitAction)) return current;
    if (explicitAction) pointerTarget = current;
    current = current.parent;
  }
  return pointerTarget;
}

function inherentlyClickableDomNode(node: SnapshotDomNode): boolean {
  if (node.nodeName === 'BUTTON' || node.nodeName === 'SUMMARY') return true;
  if (node.nodeName === 'A') return node.attributes.has('href');
  if (node.nodeName !== 'INPUT') return false;
  return ['button', 'file', 'image', 'reset', 'submit'].includes(
    normalizedText(node.attributes.get('type'), 20).toLowerCase(),
  );
}

function depthOf(
  node: Protocol.Accessibility.AXNode,
  byId: ReadonlyMap<string, Protocol.Accessibility.AXNode>,
): number {
  let depth = 0;
  let current = node;
  const visited = new Set<string>();
  while (current.parentId && !visited.has(current.parentId)) {
    visited.add(current.parentId);
    const parent = byId.get(current.parentId);
    if (!parent) break;
    depth += 1;
    current = parent;
  }
  return Math.min(depth, 40);
}

function semanticAncestorPath(
  node: Protocol.Accessibility.AXNode,
  byId: ReadonlyMap<string, Protocol.Accessibility.AXNode>,
): readonly (readonly [string, string])[] {
  const path: [string, string][] = [];
  let parentId = node.parentId;
  const visited = new Set<string>();
  while (parentId && !visited.has(parentId) && path.length < 6) {
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    const role = axText(parent.role).toLowerCase().slice(0, 100);
    const name = axText(parent.name);
    if (role && name && !OMITTED_ROLES.has(role)) path.push([role, name]);
    parentId = parent.parentId;
  }
  return path.reverse();
}

const OWNER_ROLES = new Set([
  'navigation',
  'main',
  'complementary',
  'dialog',
  'alertdialog',
  'menu',
  'menubar',
  'tree',
  'treeitem',
  'list',
  'listitem',
  'row',
  'grid',
  'table',
  'toolbar',
  'form',
  'region',
]);
const OWNER_TAG_ROLES: Readonly<Record<string, string>> = {
  NAV: 'navigation',
  MAIN: 'main',
  ASIDE: 'complementary',
  DIALOG: 'dialog',
  FORM: 'form',
  TABLE: 'table',
  TR: 'row',
  UL: 'list',
  OL: 'list',
  LI: 'listitem',
};

function semanticOwnerContext(
  node: SnapshotDomNode | undefined,
  axByBackendId: ReadonlyMap<number, Protocol.Accessibility.AXNode>,
): readonly (readonly [string, string])[] {
  const owners: [string, string][] = [];
  let parent = node?.parent;
  for (
    let depth = 0;
    parent && depth < 80 && owners.length < 4;
    depth += 1, parent = parent.parent
  ) {
    const ax = axByBackendId.get(parent.backendNodeId);
    const role = (
      axText(ax?.role) ||
      parent.attributes.get('role') ||
      OWNER_TAG_ROLES[parent.nodeName] ||
      ''
    ).toLowerCase();
    if (!OWNER_ROLES.has(role)) continue;
    const name = normalizedText(axText(ax?.name) || parent.attributes.get('aria-label'), 120);
    owners.push([role, name]);
  }
  return owners.reverse();
}

function stableDomAttributes(node: SnapshotDomNode): readonly (readonly [string, string])[] {
  const attributes: [string, string][] = [];
  for (const name of ['id', 'data-testid', 'data-test-id', 'name', 'role', 'type'] as const) {
    const value = normalizedText(node.attributes.get(name), 120);
    if (value) attributes.push([name, value]);
  }
  const structural = structuralClassTokens(node).slice(0, 4).join(' ');
  if (structural) attributes.push(['class', structural]);
  return attributes;
}

function domSemanticPath(node: SnapshotDomNode): readonly unknown[] {
  const cached = domSemanticPathCache.get(node);
  if (cached !== undefined) return cached;
  const path: unknown[] = [];
  let current: SnapshotDomNode | null = node;
  while (current && path.length < 10) {
    if (!UNSAFE_CLICK_NODE_NAMES.has(current.nodeName)) {
      path.push([current.nodeName, stableDomAttributes(current), current.sameTagOrdinal]);
    }
    current = current.parent;
  }
  const result = path.reverse();
  domSemanticPathCache.set(node, result);
  return result;
}

function domDepth(node: SnapshotDomNode): number {
  let depth = 0;
  let current = node.parent;
  while (current && depth < 40) {
    depth += 1;
    current = current.parent;
  }
  return depth;
}

function domSubtreeText(node: SnapshotDomNode, maximum = 500): string {
  const parts: string[] = [];
  let characters = 0;
  const visit = (current: SnapshotDomNode): void => {
    if (characters >= maximum) return;
    const text = normalizedText(current.ownText, maximum - characters);
    if (text) {
      parts.push(text);
      characters += text.length + 1;
    }
    for (const child of current.children) visit(child);
  };
  visit(node);
  return normalizedText(parts.join(' '), maximum);
}

function syntheticNameText(value: unknown, maximum = 200): string {
  return normalizedText(
    typeof value === 'string' ? value.replace(/[\u200B-\u200D\u2060\uFEFF]/g, ' ') : value,
    maximum,
  );
}

function identifierWords(value: string): readonly string[] {
  return value
    .replace(/__[A-Za-z0-9_-]+$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function syntheticActionHint(
  node: SnapshotDomNode,
): { readonly name: string; readonly role: string } | undefined {
  for (const attribute of ['data-testid', 'data-test-id', 'id', 'class']) {
    const values =
      attribute === 'class'
        ? (node.attributes.get(attribute) ?? '').split(/\s+/)
        : [node.attributes.get(attribute) ?? ''];
    for (const value of values) {
      const words = identifierWords(value);
      if (
        words.length === 0 ||
        (!words.some((word) => SYNTHETIC_ACTION_WORDS.has(word)) &&
          !words.some((word) => word === 'btn' || word === 'button'))
      ) {
        continue;
      }
      const nameWords = words.filter((word) => !SYNTHETIC_TECHNICAL_WORDS.has(word));
      if (nameWords.length === 0) continue;
      const phrase = nameWords.join(' ').slice(0, 200);
      const role = words.includes('checkbox')
        ? 'checkbox'
        : words.includes('radio')
          ? 'radio'
          : words.includes('switch')
            ? 'switch'
            : words.includes('option')
              ? 'option'
              : words.includes('link')
                ? 'link'
                : words.includes('tab')
                  ? 'tab'
                  : 'button';
      return { name: (phrase[0]?.toUpperCase() ?? '') + phrase.slice(1), role };
    }
  }
  return undefined;
}

function contextualSyntheticActionHint(
  node: SnapshotDomNode,
): { readonly name: string; readonly role: string } | undefined {
  let fallback: { readonly name: string; readonly role: string } | undefined;
  let current: SnapshotDomNode | null = node;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const hint = syntheticActionHint(current);
    if (hint) {
      if (identifierWords(hint.name).some((word) => SYNTHETIC_ACTION_WORDS.has(word))) {
        return hint;
      }
      fallback ??= hint;
    }
    current = current.parent;
  }
  return fallback;
}

function syntheticClickableName(
  node: SnapshotDomNode,
): { readonly name: string; readonly role: string } | undefined {
  const hint = contextualSyntheticActionHint(node);
  const name = syntheticTargetName(node, hint?.name ?? '', hint !== undefined);
  if (!name) return undefined;
  const declaredRole = normalizedText(node.attributes.get('role'), 100).toLowerCase();
  const role =
    selectableRole(node) ??
    (declaredRole && !OMITTED_ROLES.has(declaredRole)
      ? declaredRole
      : node.nodeName === 'BUTTON'
        ? 'button'
        : node.nodeName === 'A' && node.attributes.has('href')
          ? 'link'
          : node.nodeName === 'LI'
            ? 'listitem'
            : (hint?.role ?? 'generic'));
  return { name, role };
}

function syntheticTargetName(node: SnapshotDomNode, fallback: string, preferHint = false): string {
  for (const attribute of ['aria-label', 'placeholder', 'data-placeholder', 'title', 'name']) {
    const value = syntheticNameText(node.attributes.get(attribute));
    if (value) return value;
  }
  const own = syntheticNameText(domSubtreeText(node, 200));
  if (own) return own;
  if (preferHint && fallback) return fallback;
  const parent = node.parent;
  if (parent?.bounds && node.bounds) {
    const parentArea = parent.bounds[2] * parent.bounds[3];
    const nodeArea = Math.max(1, node.bounds[2] * node.bounds[3]);
    if (parentArea <= nodeArea * 6) {
      const context = syntheticNameText(domSubtreeText(parent, 200));
      if (context) return context;
    }
  }
  return fallback;
}

function syntheticImageName(node: SnapshotDomNode): string {
  for (const attribute of ['alt', 'aria-label', 'title']) {
    const value = syntheticNameText(node.attributes.get(attribute));
    if (value) return value;
  }
  return 'Content image';
}

function domEditableRole(node: SnapshotDomNode): 'searchbox' | 'textbox' | undefined {
  const role = node.attributes.get('role')?.trim().toLowerCase();
  if (role === 'searchbox') return 'searchbox';
  if (role === 'textbox') return 'textbox';
  if (node.nodeName === 'TEXTAREA') return 'textbox';
  if (node.nodeName === 'INPUT') {
    const type = node.attributes.get('type')?.trim().toLowerCase() ?? 'text';
    if (type === 'search') return 'searchbox';
    if (
      !['button', 'checkbox', 'file', 'hidden', 'image', 'radio', 'reset', 'submit'].includes(type)
    ) {
      return 'textbox';
    }
  }
  const contentEditable = node.attributes.get('contenteditable')?.trim().toLowerCase();
  return contentEditable === '' ||
    contentEditable === 'true' ||
    contentEditable === 'plaintext-only'
    ? 'textbox'
    : undefined;
}

function nearestEditableDomNode(
  start: SnapshotDomNode,
): { readonly node: SnapshotDomNode; readonly role: 'searchbox' | 'textbox' } | undefined {
  let current: SnapshotDomNode | null = start;
  while (current) {
    const role = domEditableRole(current);
    if (role && current.visible) return { node: current, role };
    current = current.parent;
  }
  return undefined;
}

function nearestDomLink(start: SnapshotDomNode): SnapshotDomNode | undefined {
  let current: SnapshotDomNode | null = start;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (current.nodeName === 'A' && current.attributes.has('href')) return current;
    current = current.parent;
  }
  return undefined;
}

function domLinkState(node: SnapshotDomNode): readonly string[] {
  return node.attributes.get('href')?.trim().startsWith('#') ? ['same-page'] : [];
}

function syntheticSemanticLocator(node: SnapshotDomNode, role: string, name: string): string {
  return JSON.stringify([[], domSemanticPath(node), role, name]).slice(
    0,
    MAX_SEMANTIC_LOCATOR_CHARACTERS,
  );
}

function semanticLocatorFor(
  node: Protocol.Accessibility.AXNode,
  target: SnapshotDomNode,
  role: string,
  name: string,
  byId: ReadonlyMap<string, Protocol.Accessibility.AXNode>,
): string {
  return JSON.stringify([
    semanticAncestorPath(node, byId),
    domSemanticPath(target),
    role,
    name,
  ]).slice(0, MAX_SEMANTIC_LOCATOR_CHARACTERS);
}

function orderedAxNodes(
  nodes: readonly Protocol.Accessibility.AXNode[],
): readonly Protocol.Accessibility.AXNode[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const childrenByParent = new Map<string, Protocol.Accessibility.AXNode[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const children = childrenByParent.get(node.parentId) ?? [];
    children.push(node);
    childrenByParent.set(node.parentId, children);
  }

  const ordered: Protocol.Accessibility.AXNode[] = [];
  const visited = new Set<string>();
  const visit = (node: Protocol.Accessibility.AXNode): void => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    ordered.push(node);
    const explicitChildren = new Set(node.childIds ?? []);
    for (const childId of explicitChildren) {
      const child = byId.get(childId);
      if (child) visit(child);
    }
    for (const child of childrenByParent.get(node.nodeId) ?? []) {
      if (!explicitChildren.has(child.nodeId)) visit(child);
    }
  };

  for (const node of nodes) {
    if (!node.parentId || !byId.has(node.parentId)) visit(node);
  }
  for (const node of nodes) visit(node);
  return ordered;
}

/** Local rendered structure, not application state or a guessed custom-tree schema. */
function scopedDomEvidence(
  target: SnapshotDomNode,
  axByBackendId: ReadonlyMap<number, Protocol.Accessibility.AXNode>,
) {
  const ancestors: SnapshotDomNode[] = [];
  const owners = new Set([
    'list',
    'tree',
    'grid',
    'table',
    'menu',
    'navigation',
    'dialog',
    'region',
  ]);
  let root = target;
  for (let depth = 0; root.parent && depth < 6; depth += 1) {
    const role =
      axText(axByBackendId.get(root.backendNodeId)?.role) ||
      root.attributes.get('role') ||
      OWNER_TAG_ROLES[root.nodeName];
    if (owners.has(role?.toLowerCase() ?? '') || root.scrollableX || root.scrollableY) break;
    if (UNSAFE_CLICK_NODE_NAMES.has(root.parent.nodeName)) break;
    ancestors.unshift(root);
    root = root.parent;
  }
  const included = new Set<SnapshotDomNode>();
  const nodes: NonNullable<SemanticPageSnapshot['scope']>['nodes'][number][] = [];
  const indexes = new Map<SnapshotDomNode, number>();
  const queue = [root, ...ancestors];
  let characters = 0;
  let truncated = false;
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const node = queue[cursor];
    if (
      !node ||
      included.has(node) ||
      !node.visible ||
      node.nodeName.startsWith('#') ||
      ['SCRIPT', 'STYLE'].includes(node.nodeName)
    )
      continue;
    const attributes: Record<string, string> = scalarDomAttributes(node);
    for (const [key, value] of node.attributes) {
      const structural = [
        'role',
        'aria-level',
        'aria-posinset',
        'aria-setsize',
        'aria-expanded',
        'aria-selected',
        'aria-label',
        'title',
      ].includes(key);
      if (structural && Object.keys(attributes).length < 12)
        attributes[key] = normalizedText(value, 80);
    }
    const parent = node.parent ? indexes.get(node.parent) : undefined;
    const evidence = {
      backendNodeId: node.backendNodeId,
      ...(parent === undefined ? {} : { parent }),
      tag: node.nodeName.toLowerCase(),
      name: normalizedText(
        axText(axByBackendId.get(node.backendNodeId)?.name) ||
          node.attributes.get('aria-label') ||
          (['INPUT', 'TEXTAREA'].includes(node.nodeName) ? '' : domSubtreeText(node, 80)),
        80,
      ),
      attributes,
    };
    const size = JSON.stringify(evidence).length;
    if (nodes.length >= 120 || characters + size > 8_000) {
      truncated = true;
      break;
    }
    characters += size;
    indexes.set(node, nodes.length);
    nodes.push(evidence);
    included.add(node);
    if (!['INPUT', 'TEXTAREA'].includes(node.nodeName)) {
      for (const child of node.children) queue.push(child);
    }
  }
  return { included, evidence: { nodes, truncated } };
}

/** Joins native AX semantics with bounded DOMSnapshot action evidence. */
export function buildSemanticPageSnapshot(
  input: BuildSemanticPageSnapshotInput,
): SemanticPageSnapshot {
  const domByBackendId = snapshotDomNodes(input.domSnapshot);
  const axById = new Map(input.axNodes.map((node) => [node.nodeId, node]));
  const axByBackendId = new Map(
    input.axNodes.flatMap((node) =>
      !node.ignored && node.backendDOMNodeId !== undefined
        ? [[node.backendDOMNodeId, node] as const]
        : [],
    ),
  );
  const entries: InternalSemanticEntry[] = [];
  const targets: InternalSemanticTarget[] = [];
  const targetIndexes = new Map<number, number>();
  const seenEntries = new Set<string>();
  const representedDomBackendIds = new Set<number>();
  const domNodes = [...domByBackendId.values()];
  const snapshotIndex = new SemanticSnapshotIndex(domNodes, input.viewport);
  const clippedBoundsCache = new Map<SnapshotDomNode, SnapshotBounds | undefined>();
  const scopeTarget =
    input.scopeBackendNodeId === undefined
      ? undefined
      : domByBackendId.get(input.scopeBackendNodeId);
  if (input.scopeBackendNodeId !== undefined && (!scopeTarget || !scopeTarget.visible)) {
    throw new ElementRefStoreError(
      'STALE_REF',
      'The scoped element reference is stale. Inspect the current page again.',
    );
  }
  const scope = scopeTarget ? scopedDomEvidence(scopeTarget, axByBackendId) : undefined;

  for (const node of orderedAxNodes(input.axNodes)) {
    if (node.ignored) continue;
    const role = axText(node.role).toLowerCase().slice(0, 100);
    if (!role || OMITTED_ROLES.has(role)) continue;
    const backendNodeId = node.backendDOMNodeId;
    const domNode =
      backendNodeId !== undefined && Number.isInteger(backendNodeId)
        ? domByBackendId.get(backendNodeId)
        : undefined;
    let actions = actionsFor(node, role, domNode);
    const editableTarget =
      actions.includes('type') && domNode ? nearestEditableDomNode(domNode) : undefined;
    let targetDomNode =
      editableTarget?.node ?? (actions.length > 0 && domNode?.visible ? domNode : undefined);
    if (actions.length === 0 && domNode) {
      const customTarget = safePointerTarget(domNode);
      if (customTarget) {
        actions = ['click'];
        targetDomNode = customTarget;
      }
    }
    if (
      targetDomNode &&
      (targetDomNode.scrollableX || targetDomNode.scrollableY) &&
      !actions.includes('scroll')
    ) {
      actions = [...actions, 'scroll'];
    }
    if (!targetDomNode) actions = [];
    else if (
      fullyCoveredByHigherLayer(
        targetDomNode,
        snapshotIndex.coverageCandidates(targetDomNode.bounds),
        input.viewport,
        clippedBoundsCache,
      )
    ) {
      actions = [];
      targetDomNode = undefined;
    }

    let selectable = targetDomNode
      ? associatedSelectableControl(targetDomNode, snapshotIndex)
      : undefined;
    let independentContainerClick: { readonly name: string; readonly role: string } | undefined;
    if (
      targetDomNode &&
      selectable &&
      selectable.node.backendNodeId !== targetDomNode.backendNodeId &&
      targetDomNode.clickable &&
      targetDomNode.nodeName !== 'LABEL'
    ) {
      if (selectable.node.visible) {
        targetDomNode = selectable.node;
        actions = actions.filter((action) => action !== 'scroll');
      } else {
        independentContainerClick = syntheticClickableName(targetDomNode);
        if (independentContainerClick) selectable = undefined;
      }
    }
    const linkTarget =
      (role === 'generic' || role === 'link') && targetDomNode && actions.includes('click')
        ? nearestDomLink(targetDomNode)
        : undefined;
    const effectiveRole =
      independentContainerClick?.role ??
      selectable?.role ??
      (editableTarget
        ? EDITABLE_ROLES.has(role)
          ? role
          : editableTarget.role
        : linkTarget
          ? 'link'
          : role);
    const name =
      syntheticNameText(axText(node.name)) ||
      (targetDomNode && actions.includes('type')
        ? syntheticTargetName(
            targetDomNode,
            effectiveRole === 'searchbox' ? 'Search' : 'Editable field',
          )
        : targetDomNode && actions.includes('click')
          ? (syntheticClickableName(targetDomNode)?.name ?? '')
          : '');
    if (!name) continue;

    let targetIndex: number | undefined;
    let state = independentContainerClick
      ? axState(node).filter(
          (value) => !['checked', 'checked=false', 'selected', 'selected=false'].includes(value),
        )
      : axState(node);
    if (targetDomNode) {
      state = uniqueState([
        ...state,
        ...(linkTarget ? domLinkState(linkTarget) : []),
        ...(selectable ? domState(selectable.node, effectiveRole) : []),
        ...domState(targetDomNode, effectiveRole),
      ]);
      if (state.includes('disabled')) actions = [];
      else if (state.includes('readonly')) actions = actions.filter((action) => action !== 'type');
      if (
        actions.includes('click') &&
        hasObservableSelectionState(state) &&
        (selectable !== undefined || SELECTABLE_ROLES.has(effectiveRole))
      ) {
        actions = [...actions, 'set_checked'];
      }
    }
    if (targetDomNode && actions.length > 0) {
      const existing = targetIndexes.get(targetDomNode.backendNodeId);
      if (existing !== undefined) targetIndex = existing;
      else {
        targetIndex = targets.length;
        targetIndexes.set(targetDomNode.backendNodeId, targetIndex);
        const scrollMetrics = scrollMetricsFor(targetDomNode);
        const scrollParentBackendNodeId =
          scrollMetrics === undefined
            ? undefined
            : nearestScrollableAncestorBackendNodeId(targetDomNode);
        targets.push({
          target: {
            backendNodeId: targetDomNode.backendNodeId,
            ...(selectable === undefined ||
            selectable.node.backendNodeId === targetDomNode.backendNodeId
              ? {}
              : { stateBackendNodeId: selectable.node.backendNodeId }),
            documentFrameId: targetDomNode.documentFrameId,
            role: effectiveRole,
            name,
            semanticLocator: semanticLocatorFor(node, targetDomNode, effectiveRole, name, axById),
            state,
            actions,
            ...(scrollMetrics === undefined ? {} : { scrollMetrics }),
            ...(scrollParentBackendNodeId === undefined ? {} : { scrollParentBackendNodeId }),
          },
          ...(targetDomNode.paintOrder === undefined
            ? {}
            : { paintOrder: targetDomNode.paintOrder }),
        });
      }
    }

    const dedupeKey =
      targetIndex === undefined
        ? `passive:${node.parentId ?? 'root'}:${effectiveRole}:${name}`
        : `target:${String(targetIndex)}:${name}`;
    if (seenEntries.has(dedupeKey)) continue;
    seenEntries.add(dedupeKey);
    const inViewport = viewportMembership(targetDomNode ?? domNode, input.viewport);
    const context =
      targetIndex === undefined ? [] : semanticOwnerContext(targetDomNode, axByBackendId);
    const hierarchy = explicitHierarchy(domNode, node);
    const domContext = hierarchy ? undefined : rawDomContext(targetDomNode ?? domNode);
    entries.push({
      identity: `${input.frame}:ax:${node.nodeId}`,
      ...(domNode === undefined ? {} : { domBackendNodeId: domNode.backendNodeId }),
      entry: {
        depth: depthOf(node, axById),
        role: effectiveRole,
        name,
        ...(targetIndex === undefined ? {} : { targetIndex }),
        ...(context.length === 0 ? {} : { context }),
        ...(hierarchy === undefined ? {} : { hierarchy }),
        ...(domContext === undefined ? {} : { domContext }),
        ...(state.length === 0 ? {} : { state }),
        ...(actions.length === 0 ? {} : { actions }),
        ...(input.frame === 'main' ? {} : { frame: input.frame }),
        ...(inViewport === undefined ? {} : { inViewport }),
      },
    });
    if (domNode) representedDomBackendIds.add(domNode.backendNodeId);
  }

  for (const domNode of domNodes) {
    if (!domNode.visible || targetIndexes.has(domNode.backendNodeId)) continue;
    const editableRole = domEditableRole(domNode);
    const scrollable = domNode.scrollableX || domNode.scrollableY;
    const pointerTarget = safePointerTarget(domNode);
    const clickable =
      pointerTarget?.backendNodeId === domNode.backendNodeId &&
      (domNode.clickable || inherentlyClickableDomNode(domNode))
        ? syntheticClickableName(domNode)
        : undefined;
    if (!editableRole && !scrollable && !clickable) {
      if (!representedDomBackendIds.has(domNode.backendNodeId) && isContentImage(domNode)) {
        const inViewport = viewportMembership(domNode, input.viewport);
        entries.push({
          identity: `${input.frame}:dom:${String(domNode.backendNodeId)}`,
          domBackendNodeId: domNode.backendNodeId,
          entry: {
            depth: domDepth(domNode),
            role: 'image',
            name: syntheticImageName(domNode),
            ...(input.frame === 'main' ? {} : { frame: input.frame }),
            ...(inViewport === undefined ? {} : { inViewport }),
          },
        });
        representedDomBackendIds.add(domNode.backendNodeId);
      }
      continue;
    }
    if (
      fullyCoveredByHigherLayer(
        pointerTarget ?? domNode,
        snapshotIndex.coverageCandidates((pointerTarget ?? domNode).bounds),
        input.viewport,
        clippedBoundsCache,
      )
    ) {
      continue;
    }
    const declaredRole = normalizedText(domNode.attributes.get('role'), 100).toLowerCase();
    const role =
      editableRole ??
      clickable?.role ??
      (declaredRole && !OMITTED_ROLES.has(declaredRole) ? declaredRole : 'region');
    const state = domState(domNode, role);
    if (state.includes('disabled')) continue;
    const actions: SemanticAction[] = [];
    if (editableRole || clickable) {
      actions.push('click');
    }
    if (editableRole) {
      if (!state.includes('readonly')) actions.push('type');
    }
    if (scrollable) actions.push('scroll');
    if (
      actions.includes('click') &&
      hasObservableSelectionState(state) &&
      SELECTABLE_ROLES.has(role)
    ) {
      actions.push('set_checked');
    }
    const fallback = editableRole
      ? role === 'searchbox'
        ? 'Search'
        : 'Editable field'
      : (clickable?.name ?? 'Scrollable area');
    const name = editableRole
      ? syntheticTargetName(domNode, fallback)
      : (clickable?.name ?? syntheticTargetName(domNode, fallback));
    const context = semanticOwnerContext(domNode, axByBackendId);
    const hierarchy = explicitHierarchy(domNode, axByBackendId.get(domNode.backendNodeId));
    const domContext = hierarchy ? undefined : rawDomContext(domNode);
    const inViewport = viewportMembership(domNode, input.viewport);
    const targetIndex = targets.length;
    const scrollMetrics = scrollMetricsFor(domNode);
    const scrollParentBackendNodeId =
      scrollMetrics === undefined ? undefined : nearestScrollableAncestorBackendNodeId(domNode);
    targetIndexes.set(domNode.backendNodeId, targetIndex);
    targets.push({
      target: {
        backendNodeId: domNode.backendNodeId,
        documentFrameId: domNode.documentFrameId,
        role,
        name,
        semanticLocator: syntheticSemanticLocator(domNode, role, name),
        state,
        actions,
        ...(scrollMetrics === undefined ? {} : { scrollMetrics }),
        ...(scrollParentBackendNodeId === undefined ? {} : { scrollParentBackendNodeId }),
      },
      ...(domNode.paintOrder === undefined ? {} : { paintOrder: domNode.paintOrder }),
    });
    entries.push({
      identity: `${input.frame}:dom:${String(domNode.backendNodeId)}`,
      domBackendNodeId: domNode.backendNodeId,
      entry: {
        depth: domDepth(domNode),
        role,
        name,
        targetIndex,
        ...(context.length === 0 ? {} : { context }),
        ...(hierarchy === undefined ? {} : { hierarchy }),
        ...(domContext === undefined ? {} : { domContext }),
        ...(state.length === 0 ? {} : { state }),
        actions,
        ...(input.frame === 'main' ? {} : { frame: input.frame }),
        ...(inViewport === undefined ? {} : { inViewport }),
      },
    });
  }

  const scrollOwnerProbes = [...new Set(input.scrollOwnerBackendNodeIds ?? [])].flatMap(
    (backendNodeId): SemanticScrollOwnerProbe[] => {
      const node = domByBackendId.get(backendNodeId);
      if (!node) return [];
      const scrollParentBackendNodeId = nearestScrollableAncestorBackendNodeId(node);
      return [
        {
          backendNodeId,
          documentFrameId: node.documentFrameId,
          ...(scrollParentBackendNodeId === undefined ? {} : { scrollParentBackendNodeId }),
        },
      ];
    },
  );
  return {
    ...compactTargetEntries(
      scope
        ? entries.filter((wrapped) => {
            const backendNodeId =
              wrapped.entry.targetIndex === undefined
                ? wrapped.domBackendNodeId
                : targets[wrapped.entry.targetIndex]?.target.backendNodeId;
            const node =
              backendNodeId === undefined ? undefined : domByBackendId.get(backendNodeId);
            if (!node) return false;
            return (
              scope.included.has(node) ||
              (node.nodeName === '#TEXT' && node.parent !== null && scope.included.has(node.parent))
            );
          })
        : entries,
      targets,
    ),
    hasVisualSurface: domNodes.some(isVisualSurface),
    scrollOwnerProbes,
    ...(scope === undefined ? {} : { scope: scope.evidence }),
  };
}
