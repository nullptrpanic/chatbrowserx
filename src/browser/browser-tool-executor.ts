import type { ParsedBrowserToolCall } from '../tools/browser/contract';
import { isAbortFailure, throwIfAborted as assertNotAborted } from '../shared/abort';
import { fnv1a32Hex } from '../shared/hash';
import type {
  BrowserExecutionContext,
  BrowserExecutionPort,
  BrowserSessionLifecyclePort,
  BrowserToolExecutionResult,
  BrowserToolFailure,
  BrowserToolFailureCode,
} from './browser-execution-types';
import { BrowserTabError, type BrowserTabPort, type BrowserTabState } from './tab-service';
import type { ElementRefStore } from './observation/element-ref-store';
import type { PageInspectionOptions, PageObservationResult } from './observation/page-observer';
import type { BrowserActionPort, BrowserActionResult } from './actions/browser-action-executor';
import type { NetworkCapturePort } from './network/network-capture-registry';
import { readSelectionState } from './selection-state';
import { compactBrowserModelOutput } from './browser-model-output';
import { sanitizeBrowserOutputUrls } from './sanitize-url';
import {
  TabObservationStateStore,
  type ScreenshotCoordinateScale,
  type SelectableRefIdentity,
} from './tab-observation-state';

const MAX_OUTPUT_CHARACTERS = 100 * 1_024;
const MIN_MODEL_OUTPUT_SAVINGS_CHARACTERS = 128;
const RELOAD_RECOVERY_FAILURES = new Set<BrowserToolFailureCode>([
  'LOAD_TIMEOUT',
  'PAGE_UNAVAILABLE',
  'INVALID_PAGE_RESPONSE',
  'BROWSER_OPERATION_FAILED',
]);
const FRESH_OBSERVATION_FAILURES = new Set<BrowserToolFailureCode>([
  'STALE_REF',
  'ATTACHMENT_VERIFICATION_FAILED',
  'TYPE_VERIFICATION_FAILED',
  'ACTION_STATE_MISMATCH',
  'ACTION_STATE_UNAVAILABLE',
  'ACTION_TARGET_OBSCURED',
]);
const TASK_SCOPED_OPERATIONS = new Set<ParsedBrowserToolCall['operation']>([
  'navigate',
  'reload',
  'inspect',
  'capture_screenshot',
  'paste_image',
  'click',
  'set_checked',
  'set_checked_many',
  'type',
  'keypress',
  'scroll',
  'hover',
  'select',
  'drag',
  'wait',
  'click_point',
  'drag_point',
  'network_start',
  'network_list',
  'network_get',
  'network_stop',
]);
const POST_ACTION_OBSERVATION_OPERATIONS = new Set<ParsedBrowserToolCall['operation']>([
  'click',
  'type',
  'keypress',
  'scroll',
  'select',
  'drag',
  'wait',
  'click_point',
  'drag_point',
]);
const POST_ACTION_SETTLE_OPERATIONS = new Set<ParsedBrowserToolCall['operation']>([
  'click',
  'type',
  'keypress',
  'scroll',
  'select',
  'drag',
  'click_point',
  'drag_point',
]);
const POST_ACTION_SETTLE_TIMEOUT_MS = 1_500;
const POST_TYPE_FOLLOW_UP_SETTLE_TIMEOUT_MS = 1_000;
const MAX_SCROLL_SEGMENTS_PER_CALL = 8;
const MAX_SCROLL_OBSERVATION_CHARACTERS = 68 * 1_024;
const RESERVED_SCROLL_OBSERVATION_CHARACTERS = 34 * 1_024;
const MAX_SCROLL_TRAVERSAL_OBSERVATION_CHARACTERS = 96 * 1_024;
const RESERVED_SCROLL_TRAVERSAL_OBSERVATION_CHARACTERS = 36 * 1_024;
const SCROLL_TRAVERSAL_TARGET_FRACTION = 0.8;
const NETWORK_REQUEST_NOT_FOUND_MESSAGE =
  'One or more request IDs are not in the current capture snapshot. Call browser_network_list again with cursor="" and copy requestId values exactly before retrying browser_network_get.';

export interface BrowserToolExecutorDependencies {
  readonly tabs: BrowserTabPort;
  readonly observer?: {
    inspect(
      tabId: number,
      mode: 'content' | 'interactive' | 'interactive_deep' | 'screenshot',
      signal: AbortSignal,
      options?: PageInspectionOptions,
    ): Promise<PageObservationResult>;
    capture?(tabId: number, signal: AbortSignal): Promise<PageObservationResult>;
    invalidateInteractiveSnapshots?(): void;
    invalidateTab?(tabId: number): void;
  };
  readonly actions?: BrowserActionPort;
  readonly network?: NetworkCapturePort;
  readonly sessions?: BrowserSessionLifecyclePort;
  readonly refs?: Pick<ElementRefStore, 'invalidate'>;
}

function failure(
  code: BrowserToolFailureCode,
  message: string,
  retryable: boolean,
  needsInspect: boolean,
  stage?: BrowserToolFailure['stage'],
): BrowserToolFailure {
  return {
    ok: false,
    code,
    message,
    retryable,
    needsInspect,
    ...(stage ? { stage } : {}),
  };
}

const BROWSER_ACTION_FAILURE_STAGES = new Set<NonNullable<BrowserToolFailure['stage']>>([
  'focus',
  'insert',
  'readback',
  'submit',
]);

function browserActionFailureStage(error: unknown): BrowserToolFailure['stage'] {
  if (typeof error !== 'object' || error === null) return undefined;
  if (
    'stage' in error &&
    typeof error.stage === 'string' &&
    BROWSER_ACTION_FAILURE_STAGES.has(error.stage as NonNullable<BrowserToolFailure['stage']>)
  ) {
    return error.stage as NonNullable<BrowserToolFailure['stage']>;
  }
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  if (message === 'The focused editor could not receive the requested text.') return 'insert';
  if (
    message === 'The focused editable value did not contain the requested input.' ||
    message === 'The target did not retain the requested text.'
  ) {
    return 'readback';
  }
  return undefined;
}

function failureMessageWithFreshObservation(code: BrowserToolFailureCode): string {
  switch (code) {
    case 'STALE_REF':
      return 'The element reference is stale. Fresh interactive state is attached; use only its latest refs.';
    case 'TYPE_VERIFICATION_FAILED':
      return 'The page did not retain the requested text. Fresh interactive state is attached; use it to choose the next action.';
    case 'ATTACHMENT_VERIFICATION_FAILED':
      return 'The attachment preview could not be verified. Fresh interactive state is attached; do not paste the same asset again.';
    case 'ACTION_STATE_MISMATCH':
      return 'The page did not retain the requested selection. Fresh interactive state is attached; use it to choose the next action.';
    case 'ACTION_STATE_UNAVAILABLE':
      return 'The browser could not measure the requested state. Fresh interactive state is attached; use it to choose the next action.';
    case 'ACTION_TARGET_OBSCURED':
      return 'The target is covered by another element. Fresh interactive state is attached; choose a visible target from it.';
    default:
      return 'Fresh interactive state is attached; use it to choose the next action.';
  }
}

function failureFor(error: unknown): BrowserToolFailure {
  const code =
    error instanceof BrowserTabError ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string')
      ? String(error.code)
      : 'BROWSER_OPERATION_FAILED';
  switch (code) {
    case 'COMMAND_TIMEOUT':
      return failure(
        'BROWSER_OPERATION_FAILED',
        'The browser command timed out and its result is unknown. Inspect the current page before deciding what to do; do not repeat the action blindly.',
        false,
        true,
      );
    case 'INVALID_TAB':
      return failure('INVALID_TAB', 'The browser tab ID is invalid.', false, false);
    case 'ASSET_NOT_AVAILABLE':
      return failure(
        'ASSET_NOT_AVAILABLE',
        'This image asset is not available in the current task.',
        false,
        false,
      );
    case 'ATTACHMENT_VERIFICATION_FAILED':
      return failure(
        'ATTACHMENT_VERIFICATION_FAILED',
        'The editor handled the image paste, but an attachment preview could not be verified. Do not paste the same asset again; inspect the current page.',
        false,
        true,
      );
    case 'TAB_NOT_FOUND':
      return failure('TAB_NOT_FOUND', 'The browser tab no longer exists.', true, true);
    case 'TAB_NOT_CONTROLLABLE':
      return failure(
        'TAB_NOT_CONTROLLABLE',
        'This browser tab cannot be controlled.',
        false,
        false,
      );
    case 'URL_NOT_ALLOWED':
      return failure('URL_NOT_ALLOWED', 'This browser URL cannot be controlled.', false, false);
    case 'LOAD_TIMEOUT':
      return failure('LOAD_TIMEOUT', 'The page did not become ready in time.', true, true);
    case 'PAGE_UNAVAILABLE':
      return failure(
        'PAGE_UNAVAILABLE',
        'The page content bridge is unavailable. Continue with mode interactive; do not reload solely for this error.',
        false,
        true,
      );
    case 'INVALID_PAGE_RESPONSE':
      return failure(
        'INVALID_PAGE_RESPONSE',
        'The page content bridge returned an invalid response. Continue with mode interactive; do not reload solely for this error.',
        false,
        true,
      );
    case 'NETWORK_CAPTURE_LOST':
      return failure(
        'NETWORK_CAPTURE_LOST',
        'Network capture was lost. Start capture again.',
        true,
        false,
      );
    case 'NETWORK_CAPTURE_ACTIVE':
      return failure(
        'NETWORK_CAPTURE_ACTIVE',
        'Network capture is still active. Complete the workflow and stop capture before reading requests.',
        true,
        false,
      );
    case 'NETWORK_LIST_CURSOR_INVALID':
      return failure(
        'NETWORK_LIST_CURSOR_INVALID',
        'The network list cursor expired or does not match this query. List again with cursor="".',
        true,
        false,
      );
    case 'NETWORK_REQUEST_NOT_FOUND':
      return failure('NETWORK_REQUEST_NOT_FOUND', NETWORK_REQUEST_NOT_FOUND_MESSAGE, true, false);
    case 'REF_NOT_FOUND':
    case 'REF_SCOPE_MISMATCH':
    case 'STALE_REF':
    case 'AMBIGUOUS_TARGET':
      return failure(
        'STALE_REF',
        'The element reference is stale. Inspect interactive elements again.',
        true,
        true,
      );
    case 'POINT_OUT_OF_VIEWPORT':
      return failure(
        'POINT_OUT_OF_VIEWPORT',
        'The point is outside the current viewport. Take a new screenshot.',
        true,
        true,
      );
    case 'STALE_SCREENSHOT':
      return failure(
        'STALE_SCREENSHOT',
        'The screenshot no longer represents the current page state. Take a new screenshot before using coordinates.',
        true,
        true,
      );
    case 'TYPE_VERIFICATION_FAILED':
      return failure(
        'TYPE_VERIFICATION_FAILED',
        'The page did not retain the requested text. Inspect the editor and try again.',
        true,
        true,
        browserActionFailureStage(error),
      );
    case 'ACTION_STATE_MISMATCH':
      return failure(
        'ACTION_STATE_MISMATCH',
        'The page did not retain the requested selection. Inspect fresh refs before another action.',
        false,
        true,
      );
    case 'ACTION_STATE_UNAVAILABLE':
      return failure(
        'ACTION_STATE_UNAVAILABLE',
        'The browser could not measure the requested state. Inspect fresh refs before another action.',
        true,
        true,
      );
    case 'ACTION_TARGET_OBSCURED':
      return failure(
        'ACTION_TARGET_OBSCURED',
        'The target is covered by another element. Inspect the page before retrying.',
        true,
        true,
      );
    case 'WAIT_TIMEOUT':
      return failure(
        'WAIT_TIMEOUT',
        'The page did not reach the requested condition in time.',
        true,
        true,
      );
    case 'DEBUGGER_UNAVAILABLE':
      return failure(
        'DEBUGGER_UNAVAILABLE',
        'The browser debugger is unavailable for this tab.',
        true,
        false,
      );
    case 'HISTORY_UNAVAILABLE':
      return failure(
        'HISTORY_UNAVAILABLE',
        'The requested browser history entry is unavailable.',
        false,
        true,
      );
    case 'UNSUPPORTED_ACTION':
      return failure(
        'UNSUPPORTED_ACTION',
        'This browser action is unsupported for the selected target.',
        false,
        true,
      );
    case 'SELECTABLE_ACTION_REQUIRED':
      return failure(
        'SELECTABLE_ACTION_REQUIRED',
        'This ref advertises set_checked; use browser_set_checked instead of browser_click.',
        true,
        false,
      );
    default:
      return failure(
        'BROWSER_OPERATION_FAILED',
        'The browser operation could not be completed.',
        true,
        true,
      );
  }
}

function success(tab: BrowserTabState, data: Readonly<Record<string, unknown>>) {
  return {
    ok: true as const,
    tabId: tab.tabId,
    url: tab.url,
    data,
    observation: null,
  };
}

function result(
  operation: ParsedBrowserToolCall['operation'],
  output: unknown,
  attachmentIds: readonly string[] = [],
  modelAttachmentIds?: readonly string[],
): BrowserToolExecutionResult {
  const sanitizedOutput = sanitizeBrowserOutputUrls(output);
  const serialized = JSON.stringify(sanitizedOutput);
  const compact = operation === 'scroll' ? compactBrowserModelOutput(serialized) : serialized;
  if (
    serialized.length <= MAX_OUTPUT_CHARACTERS ||
    (compact.length < serialized.length && compact.length <= MAX_OUTPUT_CHARACTERS)
  ) {
    return {
      output: serialized,
      ...(serialized.length - compact.length >= MIN_MODEL_OUTPUT_SAVINGS_CHARACTERS
        ? { modelOutput: compact }
        : {}),
      attachmentIds,
      ...(modelAttachmentIds === undefined ? {} : { modelAttachmentIds }),
    };
  }
  return {
    output: JSON.stringify(
      failure(
        'RESULT_TOO_LARGE',
        'The browser result was too large. Narrow the request and try again.',
        true,
        false,
      ),
    ),
    attachmentIds: [],
  };
}

function browserFailure(value: unknown): BrowserToolFailure | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('ok' in value) ||
    value.ok !== false ||
    !('code' in value) ||
    typeof value.code !== 'string'
  ) {
    return null;
  }
  return value as BrowserToolFailure;
}

function hasSelectableRef(data: Readonly<Record<string, unknown>>): boolean {
  if (!Array.isArray(data.elements)) return false;
  return data.elements.some((element) => {
    if (typeof element !== 'object' || element === null) return false;
    const value = element as {
      readonly ref?: unknown;
      readonly a?: unknown;
      readonly actions?: unknown;
    };
    const actions = Array.isArray(value.a)
      ? value.a
      : Array.isArray(value.actions)
        ? value.actions
        : [];
    return typeof value.ref === 'string' && value.ref.length > 0 && actions.includes('set_checked');
  });
}

function interactiveSnapshotId(data: Readonly<Record<string, unknown>>): string | null {
  return typeof data.snapshot === 'string' && data.snapshot.length > 0 ? data.snapshot : null;
}

function selectableRefs(
  data: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, SelectableRefIdentity> | null {
  if (!Array.isArray(data.elements)) return null;
  const candidates: Array<{
    readonly ref: string;
    readonly semanticKey: string;
    readonly selected: boolean | undefined;
  }> = [];
  const counts = new Map<string, number>();
  for (const element of data.elements) {
    if (typeof element !== 'object' || element === null) continue;
    const value = element as {
      readonly ref?: unknown;
      readonly r?: unknown;
      readonly n?: unknown;
      readonly s?: unknown;
      readonly a?: unknown;
      readonly actions?: unknown;
    };
    const actions = Array.isArray(value.a)
      ? value.a
      : Array.isArray(value.actions)
        ? value.actions
        : [];
    if (
      typeof value.ref !== 'string' ||
      value.ref.length === 0 ||
      typeof value.n !== 'string' ||
      value.n.length === 0 ||
      !actions.includes('set_checked')
    ) {
      continue;
    }
    const semanticKey = JSON.stringify([
      typeof value.r === 'string' ? value.r : 'generic',
      value.n,
    ]);
    candidates.push({
      ref: value.ref,
      semanticKey,
      selected: readSelectionState(value.s),
    });
    counts.set(semanticKey, (counts.get(semanticKey) ?? 0) + 1);
  }
  return new Map(
    candidates
      .filter(({ semanticKey }) => counts.get(semanticKey) === 1)
      .map(({ ref, semanticKey, selected }) => [ref, { semanticKey, selected }]),
  );
}

function semanticStructure(data: Readonly<Record<string, unknown>>): string | null {
  if (!Array.isArray(data.elements)) return null;
  return JSON.stringify(
    data.elements.map((element) => {
      if (typeof element !== 'object' || element === null) return null;
      const value = element as {
        readonly d?: unknown;
        readonly r?: unknown;
        readonly n?: unknown;
        readonly a?: unknown;
        readonly actions?: unknown;
        readonly f?: unknown;
      };
      return [
        typeof value.d === 'number' ? value.d : null,
        typeof value.r === 'string' ? value.r : 'generic',
        typeof value.n === 'string' ? value.n : '',
        Array.isArray(value.a) ? value.a : Array.isArray(value.actions) ? value.actions : [],
        typeof value.f === 'string' ? value.f : null,
      ];
    }),
  );
}

function tabId(arguments_: unknown): number {
  return (arguments_ as { readonly tabId: number }).tabId;
}

interface TaskTargetResolution {
  readonly tabId: number | null;
  readonly failure: BrowserToolFailure | null;
}

function screenshotCoordinateScale(
  data: Readonly<Record<string, unknown>>,
): ScreenshotCoordinateScale | null {
  const width = data.width;
  const height = data.height;
  const viewportWidth = data.viewportWidth;
  const viewportHeight = data.viewportHeight;
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0 ||
    typeof viewportWidth !== 'number' ||
    !Number.isFinite(viewportWidth) ||
    viewportWidth <= 0 ||
    typeof viewportHeight !== 'number' ||
    !Number.isFinite(viewportHeight) ||
    viewportHeight <= 0
  ) {
    return null;
  }
  return { x: viewportWidth / width, y: viewportHeight / height };
}

function mapScreenshotCoordinates(
  call: ParsedBrowserToolCall,
  scale: ScreenshotCoordinateScale | undefined,
): ParsedBrowserToolCall {
  if (scale === undefined) return call;
  if (call.operation === 'drag_point') {
    const input = call.arguments as {
      readonly fromX: number;
      readonly fromY: number;
      readonly toX: number;
      readonly toY: number;
    };
    return {
      ...call,
      arguments: {
        ...(call.arguments as Readonly<Record<string, unknown>>),
        fromX: input.fromX * scale.x,
        fromY: input.fromY * scale.y,
        toX: input.toX * scale.x,
        toY: input.toY * scale.y,
      } as ParsedBrowserToolCall['arguments'],
    };
  }
  if (call.operation !== 'click_point') return call;
  const input = call.arguments as { readonly x: number; readonly y: number };
  return {
    ...call,
    arguments: {
      ...(call.arguments as Readonly<Record<string, unknown>>),
      x: input.x * scale.x,
      y: input.y * scale.y,
    } as ParsedBrowserToolCall['arguments'],
  };
}

/** Resolves zero and legacy omissions from the durable target, or selects a background tab. */
function resolveTaskTarget(
  call: ParsedBrowserToolCall,
  context: BrowserExecutionContext | undefined,
): TaskTargetResolution {
  if (!TASK_SCOPED_OPERATIONS.has(call.operation)) return { tabId: null, failure: null };
  const explicitTabId = (call.arguments as { readonly tabId?: number }).tabId;
  if (explicitTabId !== undefined && explicitTabId !== 0) {
    return { tabId: explicitTabId, failure: null };
  }
  if (context?.currentTabId === undefined || context.currentTabId === null) {
    return {
      tabId: null,
      failure: failure(
        'CURRENT_TAB_UNAVAILABLE',
        'This task has no current browser tab. List tabs and switch to one before continuing.',
        false,
        false,
      ),
    };
  }
  return { tabId: context.currentTabId, failure: null };
}

/** Adds the trusted target only to the internal action call, never to model-owned arguments. */
function bindTaskTarget(call: ParsedBrowserToolCall, targetTabId: number): ParsedBrowserToolCall {
  return {
    ...call,
    arguments: {
      ...(call.arguments as Readonly<Record<string, unknown>>),
      tabId: targetTabId,
    },
  };
}

function bindScrollDelta(
  call: ParsedBrowserToolCall,
  targetTabId: number,
  deltaX: number,
  deltaY: number,
  target = (call.arguments as { readonly target: string }).target,
): ParsedBrowserToolCall {
  const arguments_ = {
    tabId: targetTabId,
    target,
    deltaX,
    deltaY,
    maxSegments: 1,
    stopText: '',
  } as ParsedBrowserToolCall['arguments'];
  return {
    ...call,
    name: 'browser_scroll',
    operation: 'scroll',
    arguments: arguments_,
    argumentsJson: JSON.stringify(arguments_),
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function continuationDelta(value: unknown): number | null {
  const measured = finiteNumber(value);
  return measured === null ? null : Math.sign(measured) * Math.ceil(Math.abs(measured));
}

function adaptiveScrollTraversalDelta(delta: number, targetSize: number | undefined): number {
  if (delta === 0 || targetSize === undefined || !Number.isFinite(targetSize) || targetSize <= 0) {
    return delta;
  }
  const targetLimit = Math.max(1, Math.floor(targetSize * SCROLL_TRAVERSAL_TARGET_FRACTION));
  return Math.sign(delta) * Math.min(Math.abs(delta), targetLimit);
}

function scrollCanContinue(data: Readonly<Record<string, unknown>>): boolean {
  const remainingDeltaX = finiteNumber(data.remainingDeltaX);
  const remainingDeltaY = finiteNumber(data.remainingDeltaY);
  if (
    data.action !== 'scroll' ||
    data.requestedDeltaApplied !== false ||
    data.boundaryVerified === true ||
    remainingDeltaX === null ||
    remainingDeltaY === null ||
    (remainingDeltaX === 0 && remainingDeltaY === 0)
  ) {
    return false;
  }
  return (
    (finiteNumber(data.actualDeltaX) ?? 0) !== 0 ||
    (finiteNumber(data.actualDeltaY) ?? 0) !== 0 ||
    data.contentChanged === true ||
    data.extentChanged === true ||
    data.loadedMore === true ||
    data.needsBoundaryProbe === true
  );
}

interface ScrollSegmentAggregate {
  readonly action: BrowserActionResult;
  readonly data: Readonly<Record<string, unknown>>;
  readonly observations: readonly Readonly<Record<string, unknown>>[];
  readonly verificationUnavailable: boolean;
}

type ScrollTraversalStopReason =
  | 'text_seen'
  | 'boundary_verified'
  | 'cycle_detected'
  | 'sample_limit'
  | 'no_progress'
  | 'evidence_budget'
  | 'segment_limit'
  | 'observation_unavailable'
  | 'page_unsettled'
  | 'action_failure';

function isTraversalScroll(call: ParsedBrowserToolCall): boolean {
  if (call.operation !== 'scroll') return false;
  const input = call.arguments as {
    readonly maxSegments: number;
    readonly stopText: string;
  };
  return input.maxSegments > 1 || input.stopText.trim().length > 0;
}

function normalizedVisibleText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
}

function semanticEntryContainsText(value: unknown, marker: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Readonly<Record<string, unknown>>;
  const candidates: string[] = [];
  if (typeof entry.n === 'string') candidates.push(entry.n);
  if (typeof entry.s === 'string') candidates.push(entry.s);
  if (Array.isArray(entry.s)) {
    for (const state of entry.s) if (typeof state === 'string') candidates.push(state);
  }
  return candidates.some((candidate) => normalizedVisibleText(candidate).includes(marker));
}

function interactiveObservationContainsText(
  observation: Readonly<Record<string, unknown>>,
  marker: string,
): boolean {
  if (marker.length === 0) return false;
  if (
    Array.isArray(observation.elements) &&
    observation.elements.some((entry) => semanticEntryContainsText(entry, marker))
  ) {
    return true;
  }
  return (
    Array.isArray(observation.upsert) &&
    observation.upsert.some((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
      return semanticEntryContainsText((item as Readonly<Record<string, unknown>>).e, marker);
    })
  );
}

function semanticObservationContentKey(
  observation: Readonly<Record<string, unknown>>,
): string | null {
  const coverageValue = observation.coverage;
  const coverage =
    typeof coverageValue === 'object' && coverageValue !== null && !Array.isArray(coverageValue)
      ? (coverageValue as Readonly<Record<string, unknown>>)
      : null;
  if (typeof coverage?.contentKey === 'string' && coverage.contentKey.length > 0) {
    return coverage.contentKey;
  }
  const entries = Array.isArray(observation.elements)
    ? observation.elements
    : Array.isArray(observation.upsert)
      ? observation.upsert.flatMap((item) => {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) return [];
          const entry = (item as Readonly<Record<string, unknown>>).e;
          return typeof entry === 'object' && entry !== null && !Array.isArray(entry)
            ? [entry]
            : [];
        })
      : [];
  if (entries.length === 0) return null;
  const value = JSON.stringify(
    entries.map((entry) => {
      const record = entry as Readonly<Record<string, unknown>>;
      return [record.r ?? 'generic', record.n ?? '', record.s ?? [], record.f ?? 'main'];
    }),
  );
  return fnv1a32Hex(value);
}

function requiredTaskTabId(resolution: TaskTargetResolution): number {
  if (resolution.tabId === null) throw new Error('Task-scoped browser target is unavailable.');
  return resolution.tabId;
}

function throwIfAborted(signal: AbortSignal): void {
  assertNotAborted(signal, 'Browser operation was aborted.');
}

/** Dispatches validated browser calls and always returns a bounded, normalized result. */
export class BrowserToolExecutor implements BrowserExecutionPort {
  readonly #dependencies: BrowserToolExecutorDependencies;
  readonly #retainedTabsByRunner = new Map<string, Set<number>>();
  readonly #tabState = new TabObservationStateStore();

  constructor(dependencies: BrowserToolExecutorDependencies) {
    this.#dependencies = dependencies;
  }

  resetObservationBaselines(): void {
    this.#tabState.clearObservationCaches();
    this.#dependencies.observer?.invalidateInteractiveSnapshots?.();
  }

  invalidateTab(tabId: number): void {
    this.#tabState.invalidateNavigation(tabId);
  }

  async release(sessionOwnerId: string): Promise<void> {
    const ownedTabs = this.#retainedTabsByRunner.get(sessionOwnerId);
    this.#retainedTabsByRunner.delete(sessionOwnerId);
    if (ownedTabs) {
      for (const ownedTabId of ownedTabs) {
        let retainedByOther = false;
        for (const tabs of this.#retainedTabsByRunner.values()) {
          if (tabs.has(ownedTabId)) {
            retainedByOther = true;
            break;
          }
        }
        if (!retainedByOther) {
          this.#tabState.clearTab(ownedTabId);
          this.#dependencies.observer?.invalidateTab?.(ownedTabId);
        }
      }
    }
    const sessions = this.#dependencies.sessions;
    if (!sessions) return;
    await sessions.releaseOwner(sessionOwnerId);
  }

  async execute(
    call: ParsedBrowserToolCall,
    signal: AbortSignal,
    context?: BrowserExecutionContext,
  ): Promise<BrowserToolExecutionResult> {
    throwIfAborted(signal);
    let recoveryTabId: number | null = null;
    try {
      const taskTarget = resolveTaskTarget(call, context);
      if (taskTarget.failure !== null) return result(call.operation, taskTarget.failure);
      recoveryTabId = taskTarget.tabId;
      let output: unknown;
      let attachmentIds: readonly string[] = [];
      let modelAttachmentIds: readonly string[] | undefined;
      switch (call.operation) {
        case 'list_tabs': {
          const tabs = await this.#dependencies.tabs.list(context?.currentTabId);
          const currentTabId =
            tabs.find((tab) => tab.tabId === context?.currentTabId)?.tabId ?? null;
          output = {
            ok: true,
            tabId: null,
            url: null,
            data: { tabs, currentTabId },
            observation: null,
          };
          break;
        }
        case 'open_tab': {
          const input = call.arguments as {
            readonly url: string;
            readonly activate: boolean;
          };
          const tab = await this.#dependencies.tabs.open(input.url, input.activate);
          output = success(tab, { title: tab.title, active: tab.active });
          break;
        }
        case 'switch_tab': {
          const tab = await this.#dependencies.tabs.get(tabId(call.arguments));
          output = success(tab, { title: tab.title, active: tab.active });
          break;
        }
        case 'close_tab': {
          const targetTabId = tabId(call.arguments);
          await this.#dependencies.tabs.close(targetTabId, signal);
          this.#tabState.clearTab(targetTabId);
          this.#dependencies.refs?.invalidate(targetTabId);
          this.#dependencies.observer?.invalidateTab?.(targetTabId);
          this.#dependencies.sessions?.forgetTab?.(targetTabId);
          output = {
            ok: true,
            tabId: targetTabId,
            url: null,
            data: { closed: true },
            observation: null,
          };
          break;
        }
        case 'navigate': {
          const input = call.arguments as { readonly url: string };
          const targetTabId = requiredTaskTabId(taskTarget);
          const tab = await this.#dependencies.tabs.navigate(targetTabId, input.url, signal);
          this.#tabState.invalidateNavigation(targetTabId);
          this.#dependencies.refs?.invalidate(targetTabId);
          this.#dependencies.observer?.invalidateTab?.(targetTabId);
          output = success(tab, { title: tab.title, active: tab.active });
          break;
        }
        case 'reload': {
          const targetTabId = requiredTaskTabId(taskTarget);
          const recovery = this.#tabState.reloadRecoveryByTab.get(targetTabId);
          if (recovery?.reloadAttempted) {
            output = failure(
              'REPEATED_RECOVERY_BLOCKED',
              'Reload already failed to recover this browser error. Continue with another inspection or action strategy.',
              false,
              true,
            );
            break;
          }
          const tab = await this.#dependencies.tabs.reload(targetTabId, signal);
          this.#tabState.invalidateNavigation(targetTabId);
          this.#dependencies.refs?.invalidate(targetTabId);
          this.#dependencies.observer?.invalidateTab?.(targetTabId);
          if (recovery) {
            this.#tabState.reloadRecoveryByTab.set(targetTabId, {
              ...recovery,
              reloadAttempted: true,
            });
          }
          output = success(tab, {
            title: tab.title,
            active: tab.active,
            reloaded: true,
          });
          break;
        }
        case 'inspect': {
          if (!this.#dependencies.observer) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          const input = call.arguments as {
            readonly mode: 'content' | 'interactive' | 'interactive_deep' | 'screenshot';
            readonly visualReason?: string;
            readonly since?: string;
            readonly ref?: string;
          };
          const targetTabId = requiredTaskTabId(taskTarget);
          if (input.mode !== 'screenshot') this.#tabState.screenshotScales.delete(targetTabId);
          if (input.mode === 'screenshot') {
            const allowed = this.#tabState.visualFallbackByTab.get(targetTabId);
            const mismatchFallback = this.#tabState.stateMismatchFallbackByTab.has(targetTabId);
            if (allowed === undefined && !mismatchFallback) {
              output = failure(
                'INTERACTIVE_INSPECTION_REQUIRED',
                'Inspect the page with mode interactive before requesting a screenshot.',
                true,
                true,
              );
              break;
            }
            if (!allowed && !mismatchFallback && !input.visualReason?.trim()) {
              output = failure(
                'SEMANTIC_INSPECTION_AVAILABLE',
                'The current accessibility tree already contains sufficient semantic targets. Continue with refs and verify state with mode interactive.',
                false,
                false,
              );
              break;
            }
          }
          if (input.mode !== 'content') {
            await this.#retainRunner(targetTabId, context?.sessionOwnerId);
          }
          const captureEpoch = this.#tabState.navigationEpoch(targetTabId);
          const observed: PageObservationResult =
            input.since === undefined && !input.ref
              ? await this.#dependencies.observer.inspect(targetTabId, input.mode, signal)
              : await this.#dependencies.observer.inspect(targetTabId, input.mode, signal, {
                  ...(input.since === undefined ? {} : { since: input.since }),
                  ...(input.ref ? { ref: input.ref } : {}),
                });
          if (input.mode === 'interactive' || input.mode === 'interactive_deep') {
            if (this.#tabState.navigationEpoch(targetTabId) === captureEpoch) {
              this.#rememberInteractiveObservation(targetTabId, observed);
            }
          }
          if (input.mode === 'screenshot') {
            const scale = screenshotCoordinateScale(observed.data);
            if (scale === null || this.#tabState.navigationEpoch(targetTabId) !== captureEpoch) {
              this.#tabState.screenshotScales.delete(targetTabId);
            } else {
              this.#tabState.screenshotScales.set(targetTabId, {
                ...scale,
                navigationEpoch: captureEpoch,
                ...(observed.documentEpoch === undefined
                  ? {}
                  : { documentEpoch: observed.documentEpoch }),
              });
            }
            this.#tabState.stateMismatchFallbackByTab.delete(targetTabId);
          }
          output = {
            ok: true,
            tabId: observed.tabId,
            url: observed.url,
            data: observed.data,
            observation: observed.observation,
          };
          attachmentIds = observed.attachmentIds;
          break;
        }
        case 'capture_screenshot': {
          const capture = this.#dependencies.observer?.capture;
          if (!capture) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          const targetTabId = requiredTaskTabId(taskTarget);
          await this.#retainRunner(targetTabId, context?.sessionOwnerId);
          const observed = await capture.call(this.#dependencies.observer, targetTabId, signal);
          const attachmentId =
            typeof observed.data.attachmentId === 'string'
              ? observed.data.attachmentId
              : observed.attachmentIds[0];
          if (!attachmentId || !observed.attachmentIds.includes(attachmentId)) {
            throw new Error('Screenshot capture returned no durable asset.');
          }
          output = {
            ok: true,
            tabId: observed.tabId,
            url: observed.url,
            data: {
              mimeType: observed.data.mimeType,
              width: observed.data.width,
              height: observed.data.height,
              assetId: attachmentId,
            },
            observation: null,
          };
          attachmentIds = observed.attachmentIds;
          modelAttachmentIds = [];
          break;
        }
        case 'click':
        case 'set_checked':
        case 'set_checked_many':
        case 'paste_image':
        case 'type':
        case 'keypress':
        case 'scroll':
        case 'hover':
        case 'select':
        case 'drag':
        case 'wait':
        case 'click_point':
        case 'drag_point': {
          if (!this.#dependencies.actions) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          if (isTraversalScroll(call)) {
            if (!this.#dependencies.observer) {
              output = failure(
                'OPERATION_UNAVAILABLE',
                'This browser operation is not connected yet.',
                false,
                false,
              );
              break;
            }
            const targetTabId = requiredTaskTabId(taskTarget);
            if (this.#tabState.interactiveSnapshotByTab.get(targetTabId) === undefined) {
              output = failure(
                'INTERACTIVE_INSPECTION_REQUIRED',
                'Inspect the page with mode interactive before starting bounded scrolling.',
                true,
                true,
              );
              break;
            }
            this.#tabState.screenshotScales.delete(targetTabId);
            await this.#retainRunner(targetTabId, context?.sessionOwnerId);
            output = await this.#executeScrollTraversal(
              call,
              targetTabId,
              signal,
              context?.sessionOwnerId,
            );
            break;
          }
          if (call.operation === 'paste_image') {
            const { assetId } = call.arguments as { readonly assetId: string };
            if (!context?.availableAssetIds?.includes(assetId)) {
              output = failure(
                'ASSET_NOT_AVAILABLE',
                'This image asset is not available in the current task.',
                false,
                false,
              );
              break;
            }
          }
          const targetTabId = requiredTaskTabId(taskTarget);
          if (this.#isDuplicateFailedSelection(call, targetTabId)) {
            output = failure(
              'DUPLICATE_FAILED_ACTION',
              'The same selection already failed on this unchanged page state. Use another target or action strategy.',
              false,
              true,
            );
            break;
          }
          const screenshotScale = this.#tabState.screenshotScales.get(targetTabId);
          const coordinateAction =
            call.operation === 'click_point' || call.operation === 'drag_point';
          const screenshotStale =
            screenshotScale === undefined ||
            (screenshotScale.navigationEpoch !== undefined &&
              screenshotScale.navigationEpoch !== this.#tabState.navigationEpoch(targetTabId));
          if (coordinateAction && screenshotStale) {
            this.#tabState.screenshotScales.delete(targetTabId);
            output = failure(
              'STALE_SCREENSHOT',
              'The screenshot no longer represents the current page state. Take a new screenshot before using coordinates.',
              true,
              true,
            );
            break;
          }
          const boundCall = bindTaskTarget(
            mapScreenshotCoordinates(call, screenshotScale),
            targetTabId,
          );
          const expectedDocumentEpoch = coordinateAction
            ? screenshotScale?.documentEpoch
            : undefined;
          this.#tabState.screenshotScales.delete(targetTabId);
          await this.#retainRunner(targetTabId, context?.sessionOwnerId);
          let action = await this.#executeAction(boundCall, signal, expectedDocumentEpoch);
          if (action.failure !== undefined) {
            const normalized = failureFor(action.failure);
            if (normalized.code === 'ACTION_STATE_MISMATCH') {
              this.#tabState.stateMismatchFallbackByTab.add(targetTabId);
            }
            const fresh = await this.#observeFailureState(
              normalized,
              targetTabId,
              signal,
              context?.sessionOwnerId,
            );
            output = {
              ...(fresh === null
                ? normalized
                : {
                    ...normalized,
                    message: failureMessageWithFreshObservation(normalized.code),
                    needsInspect: false,
                  }),
              tabId: action.tabId,
              url: action.url,
              data: {
                ...action.data,
                ...(fresh === null ? {} : { verification: fresh }),
              },
              observation: action.observation,
            };
            break;
          }
          this.#clearFailedSelection(call, targetTabId);
          this.#tabState.stateMismatchFallbackByTab.delete(targetTabId);
          let verification: Readonly<Record<string, unknown>> | undefined;
          let observations: readonly Readonly<Record<string, unknown>>[] = [];
          let actionData = action.data;
          let verificationUnavailable = false;
          const baseSnapshot = this.#tabState.interactiveSnapshotByTab.get(targetTabId);
          if (
            POST_ACTION_OBSERVATION_OPERATIONS.has(call.operation) &&
            baseSnapshot !== undefined &&
            this.#dependencies.observer
          ) {
            if (
              POST_ACTION_SETTLE_OPERATIONS.has(call.operation) &&
              this.#dependencies.actions.settle
            ) {
              try {
                await this.#dependencies.actions.settle(
                  targetTabId,
                  signal,
                  POST_ACTION_SETTLE_TIMEOUT_MS,
                );
              } catch (error) {
                if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
                  throw error;
                }
                // The action already completed; the following observation is still useful.
              }
            }
            verification =
              (await this.#observeAfterAction(
                targetTabId,
                baseSnapshot,
                signal,
                context?.sessionOwnerId,
              )) ?? undefined;
            verificationUnavailable = verification === undefined;
            if (
              call.operation === 'type' &&
              (call.arguments as { readonly submit: boolean }).submit === false &&
              verification !== undefined &&
              this.#dependencies.actions.settle
            ) {
              try {
                await this.#dependencies.actions.settle(
                  targetTabId,
                  signal,
                  POST_TYPE_FOLLOW_UP_SETTLE_TIMEOUT_MS,
                );
              } catch (error) {
                if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
                  throw error;
                }
                // The first observation remains valid even if the follow-up settle times out.
              }
              const followUpBase = this.#tabState.interactiveSnapshotByTab.get(targetTabId);
              if (followUpBase !== undefined) {
                const followUp = await this.#observeAfterAction(
                  targetTabId,
                  followUpBase,
                  signal,
                  context?.sessionOwnerId,
                );
                if (followUp !== null) observations = [verification, followUp];
              }
            }
          }
          if (call.operation === 'scroll' && verification !== undefined) {
            const segmented = await this.#continueScrollSegments(
              call,
              targetTabId,
              action,
              verification,
              signal,
              context?.sessionOwnerId,
            );
            action = segmented.action;
            actionData = segmented.data;
            observations = segmented.observations;
            verificationUnavailable ||= segmented.verificationUnavailable;
          }
          output = {
            ok: true,
            tabId: action.tabId,
            url: action.url,
            data: {
              ...actionData,
              ...(observations.length > 1
                ? { observations }
                : verification === undefined
                  ? {}
                  : Object.hasOwn(actionData, 'verification')
                    ? { pageVerification: verification }
                    : { verification }),
              ...(verificationUnavailable ? { verificationUnavailable: true } : {}),
            },
            observation: action.observation,
          };
          break;
        }
        case 'network_start': {
          if (!this.#dependencies.network) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          const targetTabId = requiredTaskTabId(taskTarget);
          await this.#retainRunner(targetTabId, context?.sessionOwnerId);
          const started = await this.#dependencies.network.start(targetTabId, signal);
          output = {
            ok: true,
            tabId: targetTabId,
            url: null,
            data: started,
            observation: null,
          };
          break;
        }
        case 'network_list': {
          if (!this.#dependencies.network) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          const input = call.arguments as {
            readonly urlPattern: string;
            readonly limit: number;
            readonly mode: 'recent' | 'endpoint_sample';
            readonly cursor: string;
          };
          const targetTabId = requiredTaskTabId(taskTarget);
          const page = await this.#dependencies.network.list(
            targetTabId,
            input.urlPattern,
            input.limit,
            input.mode,
            input.cursor,
          );
          output = {
            ok: true,
            tabId: targetTabId,
            url: null,
            data: page,
            observation: null,
          };
          break;
        }
        case 'network_get': {
          if (!this.#dependencies.network) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          const input = call.arguments as {
            readonly requests: readonly {
              readonly requestId: string;
              readonly includeRequestBody: boolean;
              readonly includeResponseBody: boolean;
            }[];
          };
          const targetTabId = requiredTaskTabId(taskTarget);
          const results = await this.#dependencies.network.get(targetTabId, input.requests, signal);
          if (results.some((entry) => !entry.ok)) {
            output = failure(
              'NETWORK_REQUEST_NOT_FOUND',
              NETWORK_REQUEST_NOT_FOUND_MESSAGE,
              true,
              false,
            );
            break;
          }
          output = {
            ok: true,
            tabId: targetTabId,
            url: null,
            data: { results },
            observation: null,
          };
          break;
        }
        case 'network_stop': {
          if (!this.#dependencies.network) {
            output = failure(
              'OPERATION_UNAVAILABLE',
              'This browser operation is not connected yet.',
              false,
              false,
            );
            break;
          }
          const targetTabId = requiredTaskTabId(taskTarget);
          const stopped = await this.#dependencies.network.stop(targetTabId);
          output = {
            ok: true,
            tabId: targetTabId,
            url: null,
            data: stopped,
            observation: null,
          };
          break;
        }
        default:
          output = failure(
            'OPERATION_UNAVAILABLE',
            'This browser operation is not connected yet.',
            false,
            false,
          );
      }
      throwIfAborted(signal);
      this.#recordRecoveryOutcome(call.operation, recoveryTabId, output);
      return result(call.operation, output, attachmentIds, modelAttachmentIds);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      const normalized = failureFor(error);
      if (normalized.code === 'ACTION_STATE_MISMATCH' && recoveryTabId !== null) {
        this.#tabState.stateMismatchFallbackByTab.add(recoveryTabId);
        this.#rememberFailedSelection(call, recoveryTabId);
      }
      const fresh =
        recoveryTabId === null
          ? null
          : await this.#observeFailureState(
              normalized,
              recoveryTabId,
              signal,
              context?.sessionOwnerId,
            );
      const recovered =
        fresh === null
          ? normalized
          : {
              ...normalized,
              message: failureMessageWithFreshObservation(normalized.code),
              needsInspect: false,
              tabId: recoveryTabId,
              url: null,
              data: { verification: fresh },
              observation: null,
            };
      this.#recordRecoveryOutcome(call.operation, recoveryTabId, recovered);
      return result(call.operation, recovered);
    }
  }

  #rememberInteractiveObservation(tabId_: number, observed: PageObservationResult): void {
    this.#rememberSelectableRefs(tabId_, observed.data);
    const snapshotId = interactiveSnapshotId(observed.data);
    if (snapshotId === null) this.#tabState.interactiveSnapshotByTab.delete(tabId_);
    else this.#tabState.interactiveSnapshotByTab.set(tabId_, snapshotId);
    if (observed.scrollHierarchy === undefined) this.#tabState.scrollHierarchyByTab.delete(tabId_);
    else this.#tabState.scrollHierarchyByTab.set(tabId_, observed.scrollHierarchy);
    this.#tabState.visualFallbackByTab.set(
      tabId_,
      observed.visualFallbackAllowed ?? this.#fallbackFromElements(observed.data),
    );
    if (hasSelectableRef(observed.data)) this.#tabState.stateMismatchFallbackByTab.delete(tabId_);
  }

  #fallbackFromElements(data: Readonly<Record<string, unknown>>): boolean {
    if (!Array.isArray(data.elements)) return false;
    return !data.elements.some(
      (element) =>
        typeof element === 'object' &&
        element !== null &&
        'ref' in element &&
        typeof element.ref === 'string' &&
        element.ref.length > 0,
    );
  }

  #selectionIntent(
    call: ParsedBrowserToolCall,
    tabId_: number,
  ): { readonly semanticKey: string; readonly selected: boolean } | null {
    if (call.operation !== 'set_checked' && call.operation !== 'click') return null;
    const arguments_ = call.arguments as {
      readonly ref?: unknown;
      readonly checked?: unknown;
      readonly button?: unknown;
      readonly count?: unknown;
    };
    if (typeof arguments_.ref !== 'string') return null;
    const identity = this.#tabState.selectableRefsByTab.get(tabId_)?.get(arguments_.ref);
    if (!identity) return null;
    if (call.operation === 'set_checked') {
      return typeof arguments_.checked === 'boolean'
        ? { semanticKey: identity.semanticKey, selected: arguments_.checked }
        : null;
    }
    if (arguments_.button !== 'left' || arguments_.count !== 1 || identity.selected === undefined) {
      return null;
    }
    return { semanticKey: identity.semanticKey, selected: !identity.selected };
  }

  #isDuplicateFailedSelection(call: ParsedBrowserToolCall, tabId_: number): boolean {
    const intent = this.#selectionIntent(call, tabId_);
    if (!intent) return false;
    return (
      this.#tabState.failedSelectionsByTab.get(tabId_)?.get(intent.semanticKey) === intent.selected
    );
  }

  #rememberFailedSelection(call: ParsedBrowserToolCall, tabId_: number): void {
    const intent = this.#selectionIntent(call, tabId_);
    if (!intent) return;
    const failures = this.#tabState.failedSelectionsByTab.get(tabId_) ?? new Map<string, boolean>();
    failures.set(intent.semanticKey, intent.selected);
    this.#tabState.failedSelectionsByTab.set(tabId_, failures);
  }

  #clearFailedSelection(call: ParsedBrowserToolCall, tabId_: number): void {
    const intent = this.#selectionIntent(call, tabId_);
    if (!intent) return;
    this.#tabState.failedSelectionsByTab.get(tabId_)?.delete(intent.semanticKey);
  }

  #rememberSelectableRefs(tabId_: number, data: Readonly<Record<string, unknown>>): void {
    const refs = selectableRefs(data);
    if (refs === null) return;
    const structure = semanticStructure(data);
    const previousStructure = this.#tabState.semanticStructureByTab.get(tabId_);
    if (structure !== null) {
      this.#tabState.semanticStructureByTab.set(tabId_, structure);
      if (previousStructure !== undefined && previousStructure !== structure) {
        this.#tabState.failedSelectionsByTab.delete(tabId_);
      }
    }
    this.#tabState.selectableRefsByTab.set(tabId_, refs);
    const failures = this.#tabState.failedSelectionsByTab.get(tabId_);
    if (!failures) return;
    for (const identity of refs.values()) {
      if (identity.selected === failures.get(identity.semanticKey)) {
        failures.delete(identity.semanticKey);
      }
    }
    if (failures.size === 0) this.#tabState.failedSelectionsByTab.delete(tabId_);
  }

  #recordRecoveryOutcome(
    operation: ParsedBrowserToolCall['operation'],
    tabId_: number | null,
    output: unknown,
  ): void {
    if (tabId_ === null || operation === 'reload') return;
    const failed = browserFailure(output);
    if (failed && RELOAD_RECOVERY_FAILURES.has(failed.code)) {
      const current = this.#tabState.reloadRecoveryByTab.get(tabId_);
      this.#tabState.reloadRecoveryByTab.set(tabId_, {
        operation,
        code: failed.code,
        reloadAttempted:
          current?.operation === operation && current.code === failed.code
            ? current.reloadAttempted
            : false,
      });
      return;
    }
    if (
      failed === null &&
      (operation === 'inspect' ||
        operation === 'navigate' ||
        this.#tabState.reloadRecoveryByTab.get(tabId_)?.operation === operation)
    ) {
      this.#tabState.reloadRecoveryByTab.delete(tabId_);
    }
  }

  #executeAction(
    call: ParsedBrowserToolCall,
    signal: AbortSignal,
    expectedDocumentEpoch?: string,
  ): Promise<BrowserActionResult> {
    const actions = this.#dependencies.actions;
    if (!actions) throw new Error('Browser actions are unavailable.');
    if (call.operation === 'scroll') {
      const { tabId, target } = call.arguments as {
        readonly tabId: number;
        readonly target: string;
      };
      const hierarchy = this.#tabState.scrollHierarchyByTab.get(tabId);
      if (hierarchy && (target === hierarchy.root || hierarchy.parentByTarget.has(target))) {
        const containingTarget = hierarchy.parentByTarget.get(target);
        return actions.execute(call, signal, {
          ...(containingTarget === undefined ? {} : { containingTarget }),
          revealTarget: false,
        });
      }
    }
    if (expectedDocumentEpoch !== undefined) {
      return actions.execute(call, signal, { expectedDocumentEpoch });
    }
    return actions.execute(call, signal);
  }

  async #continueScrollSegments(
    call: ParsedBrowserToolCall,
    tabId_: number,
    initialAction: BrowserActionResult,
    initialVerification: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    runnerId: string | undefined,
  ): Promise<ScrollSegmentAggregate> {
    const actions = this.#dependencies.actions;
    if (!actions) throw new Error('Browser actions are unavailable.');
    const requested = call.arguments as {
      readonly deltaX: number;
      readonly deltaY: number;
    };
    const observations: Readonly<Record<string, unknown>>[] = [initialVerification];
    let action = initialAction;
    let segmentData = initialAction.data;
    let actualDeltaX = finiteNumber(segmentData.actualDeltaX) ?? 0;
    let actualDeltaY = finiteNumber(segmentData.actualDeltaY) ?? 0;
    let segments = Math.max(1, Math.trunc(finiteNumber(segmentData.segments) ?? 1));
    let moved = segmentData.moved === true;
    let contentChanged = segmentData.contentChanged === true;
    let extentChanged = segmentData.extentChanged === true;
    let loadedMore = segmentData.loadedMore === true;
    let continuationLimited: string | undefined;
    let continuationFailure: BrowserToolFailure | undefined;

    if (
      moved &&
      !contentChanged &&
      !extentChanged &&
      !loadedMore &&
      segmentData.boundaryVerified !== true &&
      actions.settle
    ) {
      try {
        await actions.settle(tabId_, signal, POST_ACTION_SETTLE_TIMEOUT_MS);
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        // The scroll already completed; a delayed observation can still expose virtualized content.
      }
      const baseSnapshot = this.#tabState.interactiveSnapshotByTab.get(tabId_);
      if (baseSnapshot !== undefined) {
        const delayed = await this.#observeAfterAction(tabId_, baseSnapshot, signal, runnerId);
        if (delayed !== null) {
          observations.push(delayed);
          const initialContentKey = semanticObservationContentKey(initialVerification);
          const delayedContentKey = semanticObservationContentKey(delayed);
          if (
            initialContentKey !== null &&
            delayedContentKey !== null &&
            initialContentKey !== delayedContentKey
          ) {
            contentChanged = true;
            loadedMore = true;
          }
        }
      }
    }

    let droppedObservation = false;
    while (scrollCanContinue(segmentData)) {
      throwIfAborted(signal);
      if (segments >= MAX_SCROLL_SEGMENTS_PER_CALL) {
        continuationLimited = 'segment_limit';
        break;
      }
      if (
        JSON.stringify(observations).length >
        MAX_SCROLL_OBSERVATION_CHARACTERS - RESERVED_SCROLL_OBSERVATION_CHARACTERS
      ) {
        continuationLimited = 'evidence_budget';
        break;
      }
      const deltaX = continuationDelta(segmentData.remainingDeltaX);
      const deltaY = continuationDelta(segmentData.remainingDeltaY);
      if (deltaX === null || deltaY === null || (deltaX === 0 && deltaY === 0)) break;

      let nextAction: BrowserActionResult;
      try {
        nextAction = await this.#executeAction(
          bindScrollDelta(call, tabId_, deltaX, deltaY),
          signal,
        );
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        continuationLimited = 'action_failure';
        continuationFailure = failureFor(error);
        break;
      }
      if (nextAction.failure !== undefined) {
        continuationLimited = 'action_failure';
        continuationFailure = failureFor(nextAction.failure);
        break;
      }

      action = nextAction;
      segmentData = nextAction.data;
      actualDeltaX += finiteNumber(segmentData.actualDeltaX) ?? 0;
      actualDeltaY += finiteNumber(segmentData.actualDeltaY) ?? 0;
      segments += Math.max(1, Math.trunc(finiteNumber(segmentData.segments) ?? 1));
      moved ||= segmentData.moved === true;
      contentChanged ||= segmentData.contentChanged === true;
      extentChanged ||= segmentData.extentChanged === true;
      loadedMore ||= segmentData.loadedMore === true;

      if (actions.settle) {
        try {
          await actions.settle(tabId_, signal, POST_ACTION_SETTLE_TIMEOUT_MS);
        } catch (error) {
          if (signal.aborted || (error instanceof Error && error.name === 'AbortError'))
            throw error;
          // The scroll already completed; the following observation is still useful.
        }
      }

      const baseSnapshot = this.#tabState.interactiveSnapshotByTab.get(tabId_);
      if (baseSnapshot === undefined) {
        continuationLimited = 'observation_unavailable';
        break;
      }
      const captured = await this.#captureAfterAction(tabId_, baseSnapshot, signal, runnerId);
      if (captured === null) {
        continuationLimited = 'observation_unavailable';
        break;
      }
      const observed = captured.data;
      const nextSegmentBytes =
        observations.length === 0
          ? JSON.stringify([observed]).length
          : JSON.stringify(observations).length + JSON.stringify(observed).length + 1;
      if (observations.length > 0 && nextSegmentBytes > MAX_SCROLL_OBSERVATION_CHARACTERS) {
        droppedObservation = true;
        continuationLimited = 'evidence_budget';
        break;
      }
      this.#rememberInteractiveObservation(tabId_, captured);
      observations.push(observed);
    }

    return {
      action,
      observations,
      verificationUnavailable:
        continuationLimited === 'observation_unavailable' || droppedObservation,
      data: {
        ...segmentData,
        deltaX: requested.deltaX,
        deltaY: requested.deltaY,
        actualDeltaX,
        actualDeltaY,
        segments,
        moved,
        contentChanged,
        extentChanged,
        loadedMore,
        ...(continuationLimited === undefined ? {} : { continuationLimited }),
        ...(continuationFailure === undefined ? {} : { continuationFailure }),
      },
    };
  }

  async #executeScrollTraversal(
    call: ParsedBrowserToolCall,
    tabId_: number,
    signal: AbortSignal,
    runnerId: string | undefined,
  ): Promise<unknown> {
    const actions = this.#dependencies.actions;
    if (!actions) throw new Error('Browser actions are unavailable.');
    const input = call.arguments as {
      readonly target: string;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly maxSegments: number;
      readonly stopText: string;
    };
    let scrollTargetSize: { readonly width: number; readonly height: number } | undefined;
    if (actions.measureScrollTarget) {
      try {
        scrollTargetSize = await actions.measureScrollTarget(tabId_, input.target, signal);
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        // Let the scroll action surface stale or unavailable targets through its established path.
      }
    }
    let effectiveDeltaX = adaptiveScrollTraversalDelta(input.deltaX, scrollTargetSize?.width);
    let effectiveDeltaY = adaptiveScrollTraversalDelta(input.deltaY, scrollTargetSize?.height);
    const marker = normalizedVisibleText(input.stopText);
    const observations: Readonly<Record<string, unknown>>[] = [];
    let nextDeltaX = effectiveDeltaX;
    let nextDeltaY = effectiveDeltaY;
    let currentTarget = input.target;
    let latestAction: BrowserActionResult | null = null;
    let latestSnapshot: string | null = null;
    let stopReason: ScrollTraversalStopReason | null = null;
    let continuationFailure: BrowserToolFailure | undefined;
    let segments = 0;
    let actualDeltaX = 0;
    let actualDeltaY = 0;
    let moved = false;
    let contentChanged = false;
    let extentChanged = false;
    let loadedMore = false;
    let boundaryVerified = false;
    let boundaryScope: 'page' | 'target' = 'target';
    let verificationUnavailable = false;
    let latestPosition: unknown;
    let growthSegments = 0;
    const contentKeys = new Set<string>();
    let previousContentKey: string | null = null;

    const softTraversalBudget =
      MAX_SCROLL_TRAVERSAL_OBSERVATION_CHARACTERS -
      RESERVED_SCROLL_TRAVERSAL_OBSERVATION_CHARACTERS;
    while (segments < input.maxSegments) {
      throwIfAborted(signal);
      if (observations.length > 0 && JSON.stringify(observations).length > softTraversalBudget) {
        stopReason = 'evidence_budget';
        break;
      }
      const hierarchy = this.#tabState.scrollHierarchyByTab.get(tabId_);
      const followsPageHierarchy =
        hierarchy !== undefined &&
        (currentTarget === hierarchy.root || hierarchy.parentByTarget.has(currentTarget));
      const containingTarget = followsPageHierarchy
        ? hierarchy.parentByTarget.get(currentTarget)
        : undefined;
      let action: BrowserActionResult;
      try {
        const bound = bindScrollDelta(call, tabId_, nextDeltaX, nextDeltaY, currentTarget);
        action = await this.#executeAction(bound, signal);
      } catch (error) {
        if (signal.aborted || isAbortFailure(error)) throw error;
        const normalized = failureFor(error);
        if (segments === 0) {
          const fresh = await this.#observeFailureState(normalized, tabId_, signal, runnerId);
          return fresh === null
            ? normalized
            : {
                ...normalized,
                message: failureMessageWithFreshObservation(normalized.code),
                needsInspect: false,
                tabId: tabId_,
                url: null,
                data: { verification: fresh },
                observation: null,
              };
        }
        stopReason = 'action_failure';
        continuationFailure = normalized;
        break;
      }
      if (action.failure !== undefined) {
        const normalized = failureFor(action.failure);
        if (segments === 0) {
          return {
            ...normalized,
            tabId: action.tabId,
            url: action.url,
            data: action.data,
            observation: action.observation,
          };
        }
        stopReason = 'action_failure';
        continuationFailure = normalized;
        break;
      }

      latestAction = action;
      const data = action.data;
      const ownerMovement =
        typeof data.ownerMovement === 'object' &&
        data.ownerMovement !== null &&
        !Array.isArray(data.ownerMovement)
          ? (data.ownerMovement as Readonly<Record<string, unknown>>)
          : undefined;
      const ownerDeltaX = finiteNumber(ownerMovement?.actualDeltaX) ?? 0;
      const ownerDeltaY = finiteNumber(ownerMovement?.actualDeltaY) ?? 0;
      const ownerMoved = ownerDeltaX !== 0 || ownerDeltaY !== 0;
      segments += 1;
      actualDeltaX += finiteNumber(data.actualDeltaX) ?? 0;
      actualDeltaY += finiteNumber(data.actualDeltaY) ?? 0;
      moved ||= data.moved === true || ownerMoved;
      contentChanged ||= data.contentChanged === true;
      extentChanged ||= data.extentChanged === true;
      loadedMore ||= data.loadedMore === true;
      if (data.loadedMore === true || data.extentChanged === true) growthSegments += 1;
      boundaryVerified = data.boundaryVerified === true;
      const advancedToParent =
        containingTarget !== undefined &&
        (boundaryVerified || (ownerMovement?.target === containingTarget && ownerMoved));
      if (advancedToParent) {
        currentTarget = containingTarget;
        boundaryVerified = false;
        if (actions.measureScrollTarget) {
          try {
            const parentSize = await actions.measureScrollTarget(tabId_, currentTarget, signal);
            if (parentSize) {
              scrollTargetSize = parentSize;
              effectiveDeltaX = adaptiveScrollTraversalDelta(input.deltaX, parentSize.width);
              effectiveDeltaY = adaptiveScrollTraversalDelta(input.deltaY, parentSize.height);
            }
          } catch (error) {
            if (signal.aborted || isAbortFailure(error)) throw error;
          }
        }
      } else if (boundaryVerified) {
        boundaryScope =
          followsPageHierarchy && currentTarget === hierarchy.root ? 'page' : 'target';
      }
      if (data.position !== undefined) latestPosition = data.position;

      const remainingDeltaX = continuationDelta(data.remainingDeltaX);
      const remainingDeltaY = continuationDelta(data.remainingDeltaY);
      if (
        data.requestedDeltaApplied === false &&
        remainingDeltaX !== null &&
        remainingDeltaY !== null &&
        (remainingDeltaX !== 0 || remainingDeltaY !== 0)
      ) {
        nextDeltaX = remainingDeltaX;
        nextDeltaY = remainingDeltaY;
      } else {
        nextDeltaX = effectiveDeltaX;
        nextDeltaY = effectiveDeltaY;
      }

      let pageSettled = true;
      if (actions.settle) {
        try {
          await actions.settle(tabId_, signal, POST_ACTION_SETTLE_TIMEOUT_MS);
        } catch (error) {
          if (signal.aborted || isAbortFailure(error)) throw error;
          pageSettled = false;
        }
      }

      const baseSnapshot = this.#tabState.interactiveSnapshotByTab.get(tabId_);
      if (baseSnapshot === undefined) {
        verificationUnavailable = true;
        stopReason = 'observation_unavailable';
        break;
      }
      const captured = await this.#captureAfterAction(tabId_, baseSnapshot, signal, runnerId);
      if (captured === null) {
        verificationUnavailable = true;
        stopReason = 'observation_unavailable';
        break;
      }
      const observed = captured.data;
      const nextObservationCharacters =
        observations.length === 0
          ? JSON.stringify([observed]).length
          : JSON.stringify(observations).length + JSON.stringify(observed).length + 1;
      if (
        observations.length > 0 &&
        nextObservationCharacters > MAX_SCROLL_TRAVERSAL_OBSERVATION_CHARACTERS
      ) {
        // Cannot fit even within the reserved headroom. Keep interactiveSnapshotByTab at the
        // last delivered snapshot so subsequent deltas never reference this undelivered screen.
        verificationUnavailable = true;
        stopReason = 'evidence_budget';
        break;
      }
      this.#rememberInteractiveObservation(tabId_, captured);
      observations.push(observed);
      latestSnapshot = interactiveSnapshotId(observed);
      if (latestSnapshot === null) {
        verificationUnavailable = true;
        stopReason = 'observation_unavailable';
        break;
      }
      if (!pageSettled) {
        boundaryVerified = false;
        stopReason = 'page_unsettled';
        break;
      }
      if (interactiveObservationContainsText(observed, marker)) {
        stopReason = 'text_seen';
        break;
      }
      if (boundaryVerified) {
        stopReason = 'boundary_verified';
        break;
      }
      if (advancedToParent) {
        contentKeys.clear();
        previousContentKey = null;
      }
      const contentKey = semanticObservationContentKey(observed);
      if (contentKey !== null) {
        if (
          contentKey !== previousContentKey &&
          contentKeys.has(contentKey) &&
          contentKeys.size >= 2
        ) {
          stopReason = 'cycle_detected';
          break;
        }
        contentKeys.add(contentKey);
        previousContentKey = contentKey;
      }
      const segmentProgressed =
        advancedToParent ||
        data.moved === true ||
        ownerMoved ||
        data.contentChanged === true ||
        data.extentChanged === true ||
        data.loadedMore === true ||
        (finiteNumber(data.actualDeltaX) ?? 0) !== 0 ||
        (finiteNumber(data.actualDeltaY) ?? 0) !== 0;
      if (!segmentProgressed) {
        stopReason = 'no_progress';
        break;
      }
      if (segments >= input.maxSegments) {
        stopReason = 'segment_limit';
        break;
      }
      if (JSON.stringify(observations).length > softTraversalBudget) {
        stopReason = 'evidence_budget';
        break;
      }
    }

    stopReason ??= 'segment_limit';
    const openEndedSample =
      marker.length === 0 &&
      (stopReason === 'segment_limit' || stopReason === 'evidence_budget') &&
      segments >= 4 &&
      growthSegments >= 3 &&
      growthSegments * 5 >= segments * 3;
    if (openEndedSample) stopReason = 'sample_limit';
    const continuationAvailable = ['evidence_budget', 'segment_limit'].includes(stopReason);
    const continuationRequired =
      !continuationAvailable &&
      !['text_seen', 'boundary_verified', 'cycle_detected', 'sample_limit'].includes(stopReason);
    const coverageMode =
      stopReason === 'boundary_verified'
        ? 'finite'
        : stopReason === 'cycle_detected'
          ? 'cyclic'
          : stopReason === 'sample_limit'
            ? 'open_ended'
            : 'unknown';
    const evidenceCharacters = JSON.stringify(observations).length;
    return {
      ok: true,
      tabId: latestAction?.tabId ?? tabId_,
      url: latestAction?.url ?? null,
      data: {
        action: 'scroll',
        mode: 'traverse',
        target: input.target,
        ...(currentTarget === input.target ? {} : { finalTarget: currentTarget }),
        deltaX: input.deltaX,
        deltaY: input.deltaY,
        effectiveDeltaX,
        effectiveDeltaY,
        ...(scrollTargetSize === undefined ? {} : { scrollTargetSize }),
        maxSegments: input.maxSegments,
        stopText: input.stopText,
        segments,
        actualDeltaX,
        actualDeltaY,
        moved,
        contentChanged,
        extentChanged,
        loadedMore,
        boundaryVerified,
        ...(boundaryVerified ? { boundaryScope } : {}),
        matched: stopReason === 'text_seen',
        stopReason,
        continuationRequired,
        ...(continuationAvailable ? { continuationAvailable: true } : {}),
        coverage: {
          mode: coverageMode,
          directionComplete: stopReason === 'boundary_verified',
          sampleComplete: stopReason === 'cycle_detected' || stopReason === 'sample_limit',
          uniqueBatches: contentKeys.size,
          growthSegments,
        },
        evidenceCharacters,
        observations,
        ...(latestSnapshot === null ? {} : { latestSnapshot }),
        ...(latestPosition === undefined ? {} : { position: latestPosition }),
        ...(verificationUnavailable ? { verificationUnavailable: true } : {}),
        ...(continuationFailure === undefined ? {} : { continuationFailure }),
      },
      observation: latestAction?.observation ?? null,
    };
  }

  async #captureAfterAction(
    tabId_: number,
    baseSnapshot: string,
    signal: AbortSignal,
    runnerId: string | undefined,
  ): Promise<PageObservationResult | null> {
    const observer = this.#dependencies.observer;
    if (!observer) return null;
    try {
      await this.#retainRunner(tabId_, runnerId);
      const observed = await observer.inspect(tabId_, 'interactive', signal, {
        since: baseSnapshot,
      });
      return observed ?? null;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      // The mutation already completed. Surface observation loss without replaying it.
      return null;
    }
  }

  async #observeAfterAction(
    tabId_: number,
    baseSnapshot: string,
    signal: AbortSignal,
    runnerId: string | undefined,
  ): Promise<Readonly<Record<string, unknown>> | null> {
    const observed = await this.#captureAfterAction(tabId_, baseSnapshot, signal, runnerId);
    if (observed === null) return null;
    this.#rememberInteractiveObservation(tabId_, observed);
    return observed.data;
  }

  async #observeFailureState(
    failed: BrowserToolFailure,
    tabId_: number,
    signal: AbortSignal,
    runnerId: string | undefined,
  ): Promise<Readonly<Record<string, unknown>> | null> {
    if (!failed.needsInspect || !FRESH_OBSERVATION_FAILURES.has(failed.code)) return null;
    const baseSnapshot = this.#tabState.interactiveSnapshotByTab.get(tabId_);
    if (baseSnapshot === undefined) return null;
    return this.#observeAfterAction(tabId_, baseSnapshot, signal, runnerId);
  }

  async #retainRunner(tabId_: number, runnerId: string | undefined): Promise<void> {
    if (runnerId === undefined) return;
    const retainedTabs = this.#retainedTabsByRunner.get(runnerId) ?? new Set<number>();
    if (retainedTabs.has(tabId_)) return;
    const sessions = this.#dependencies.sessions;
    if (sessions) {
      await sessions.retain(tabId_, runnerId);
    }
    retainedTabs.add(tabId_);
    this.#retainedTabsByRunner.set(runnerId, retainedTabs);
  }
}
