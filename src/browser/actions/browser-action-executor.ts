import type { Protocol } from 'devtools-protocol';
import type { ParsedBrowserToolCall } from '../../tools/browser/contract';
import { IMAGE_POLICY } from '../../attachments/attachment-policy';
import type { AttachmentRepository } from '../../persistence/attachment-repository';
import type { PageCommand } from '../../shared/protocol/message-types';
import { throwIfAborted as assertNotAborted } from '../../shared/abort';
import { bytesToBase64 } from '../../shared/base64';
import { resolveCssContentSize, resolveCssViewport } from '../cdp-layout-metrics';
import {
  DebuggerTransportError,
  withDebuggerSignal,
  type DebuggerSession,
  type DebuggerTransport,
} from '../debugger/debugger-transport';
import type {
  BrowserSessionSnapshot,
  ChildTargetSession,
  TargetSessionRegistry,
} from '../debugger/target-session-registry';
import type { NetworkCapturePort } from '../network/network-capture-registry';
import {
  ElementRefStoreError,
  type ElementRefStore,
  type ObservedElementRefState,
  type ObservedElementTarget,
  type ResolvedElementRef,
  type ViewportRect,
} from '../observation/element-ref-store';
import {
  SEMANTIC_SNAPSHOT_STYLES,
  buildSemanticPageSnapshot,
} from '../observation/semantic-page-snapshot';
import { readSelectionState } from '../selection-state';
import {
  CLICK_ELEMENT_FUNCTION,
  EDITOR_TARGET_INFO_FUNCTION,
  FIND_ACTIONABLE_POINT_FUNCTION,
  FIND_IMAGE_FILE_INPUT_TRIGGER_FUNCTION,
  FOCUSED_EDITABLE_VALUE_EXPRESSION,
  IMAGE_PASTE_STATE_FUNCTION,
  INSERT_FOCUSED_TEXT_FUNCTION,
  PASTE_IMAGE_FUNCTION,
  READ_SCROLL_STATE_FUNCTION,
  READ_SELECTION_STATE_FUNCTION,
  SCROLL_ELEMENT_FUNCTION,
  SELECT_FUNCTION,
  STAGE_SYSTEM_CLIPBOARD_IMAGE_FUNCTION,
  VERIFY_EDITOR_FOCUS_FUNCTION,
  findImageFileInputTrigger,
  inspectEditorTarget,
  pasteImageIntoEditor,
  readImagePasteState,
  stageImageOnSystemClipboard,
  waitForDomStableExpression,
  type ImagePasteState,
} from './action-scripts';
import {
  clipEditorValue,
  evaluatedEditableValue,
  expectedSelectionAfterClick,
  focusedEditableValue,
  hasImagePasteEvidence,
  inputVerification,
  isFatalDebuggerError,
  normalizeInputValue,
  parsedImagePasteState,
  partialAxSelectionState,
  quadRect,
  runtimeSelectionState,
  selectionState,
  verifiesInput,
  type EditorTargetInfo,
} from './action-helpers';
import { parseKeyChord, type ParsedKeyChord } from './key-chords';

export {
  findImageFileInputTrigger,
  inspectEditorTarget,
  pasteImageIntoEditor,
  readImagePasteState,
  stageImageOnSystemClipboard,
};

const POINTER_FEEDBACK_DEADLINE_MS = 250;
const DOM_STABLE_QUIET_MS = 500;
const POST_ACTION_SETTLE_QUIET_MS = 140;
const INPUT_SETTLE_TIMEOUT_MS = 1_500;
const INPUT_POLL_INTERVAL_MS = 75;
const SELECTION_SETTLE_TIMEOUT_MS = 1_500;
const SELECTION_POLL_INTERVAL_MS = 75;
const SCROLL_SETTLE_TIMEOUT_MS = 1_500;
const SCROLL_POLL_INTERVAL_MS = 75;
// CSSOM scroll offsets may be fractional while scrollWidth/scrollHeight are rounded integers.
const SCROLL_BOUNDARY_EPSILON_CSS_PX = 1;
const IMAGE_PASTE_SETTLE_TIMEOUT_MS = 5_000;
const IMAGE_PASTE_POLL_INTERVAL_MS = 100;

export type PointerEffect = 'move' | 'click' | 'double_click' | 'drag';

export interface PointerPagePort {
  show(
    tabId: number,
    effect: {
      readonly x: number;
      readonly y: number;
      readonly fromX: number;
      readonly fromY: number;
      readonly effect: PointerEffect;
    },
  ): Promise<void>;
}

export interface BrowserPlatformPort {
  getOs(): Promise<string>;
}

export interface BrowserActionResult {
  readonly tabId: number;
  readonly url: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly observation: Readonly<Record<string, unknown>> | null;
  /** A batch mutation may preserve a verified prefix while reporting its first failure. */
  readonly failure?: {
    readonly code: string;
    readonly stage?: BrowserActionError['stage'];
  };
}

export interface BrowserScrollTargetSize {
  readonly width: number;
  readonly height: number;
}

export interface BrowserActionExecutionContext {
  readonly containingTarget?: string;
  readonly revealTarget?: boolean;
  readonly expectedDocumentEpoch?: string;
}

export interface BrowserActionPort {
  execute(
    call: ParsedBrowserToolCall,
    signal: AbortSignal,
    context?: BrowserActionExecutionContext,
  ): Promise<BrowserActionResult>;
  measureScrollTarget?(
    tabId: number,
    target: string,
    signal: AbortSignal,
  ): Promise<BrowserScrollTargetSize | undefined>;
  settle?(tabId: number, signal: AbortSignal, timeoutMs: number): Promise<void>;
}

type PageActionInput = Extract<PageCommand, { readonly type: 'page.action.perform' }>['payload'];

export interface BrowserPageActionPort {
  performAction(
    tabId: number,
    action: PageActionInput,
  ): Promise<
    Readonly<Record<string, unknown>> & {
      readonly action: PageActionInput['action'];
      readonly applied: boolean;
      readonly url: string;
    }
  >;
}

export type BrowserActionErrorCode =
  | 'UNSUPPORTED_ACTION'
  | 'ASSET_NOT_AVAILABLE'
  | 'ATTACHMENT_VERIFICATION_FAILED'
  | 'SELECTABLE_ACTION_REQUIRED'
  | 'ACTION_STATE_MISMATCH'
  | 'ACTION_STATE_UNAVAILABLE'
  | 'ACTION_TARGET_OBSCURED'
  | 'POINT_OUT_OF_VIEWPORT'
  | 'STALE_SCREENSHOT'
  | 'HISTORY_UNAVAILABLE'
  | 'WAIT_TIMEOUT'
  | 'TYPE_VERIFICATION_FAILED';

export class BrowserActionError extends Error {
  readonly code: BrowserActionErrorCode;
  readonly stage: 'focus' | 'insert' | 'readback' | 'submit' | undefined;

  constructor(
    code: BrowserActionErrorCode,
    message: string,
    stage?: 'focus' | 'insert' | 'readback' | 'submit',
  ) {
    super(message);
    this.name = 'BrowserActionError';
    this.code = code;
    this.stage = stage;
  }
}

export interface BrowserActionExecutorDependencies {
  readonly sessions: Pick<TargetSessionRegistry, 'ensure'>;
  readonly transport: DebuggerTransport;
  readonly refs: ElementRefStore;
  readonly pointer: PointerPagePort;
  readonly platform: BrowserPlatformPort;
  readonly page?: BrowserPageActionPort;
  readonly attachments?: Pick<AttachmentRepository, 'get'>;
  readonly network?: Pick<NetworkCapturePort, 'isActive'>;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface ViewportState {
  readonly width: number;
  readonly height: number;
  readonly pageX: number;
  readonly pageY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly extentKnown: boolean;
}

function throwIfAborted(signal: AbortSignal): void {
  assertNotAborted(signal, 'Browser action was aborted.');
}

interface PreparedElementTarget {
  readonly reference: ResolvedElementRef;
  readonly session: DebuggerSession;
  readonly point: Point;
  readonly rect: ViewportRect;
}

interface RefStateObservation {
  readonly target?: ObservedElementRefState;
  readonly rebound: boolean;
  readonly changes: readonly Readonly<{
    ref: string;
    state: readonly string[];
  }>[];
}

interface ElementScrollState {
  readonly x: number;
  readonly y: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly clientWidth?: number;
  readonly clientHeight?: number;
  readonly contentKey?: string;
}

interface ElementScrollResult extends ElementScrollState {
  readonly beforeX: number;
  readonly beforeY: number;
  readonly beforeMaxX?: number;
  readonly beforeMaxY?: number;
  readonly beforeContentKey?: string;
}

interface SetCheckedExecutionResult {
  readonly ref: string;
  readonly requested: boolean;
  readonly actual: boolean;
  readonly dispatched: boolean;
  readonly strategy: string;
  readonly state: readonly string[];
  readonly target: ObservedElementRefState;
  readonly changes: readonly Readonly<{
    ref: string;
    state: readonly string[];
  }>[];
}

function input<T>(call: ParsedBrowserToolCall): T {
  return call.arguments as T;
}

/** Executes already-checkpointed browser actions through semantic refs or validated viewport points. */
export class BrowserActionExecutor implements BrowserActionPort {
  readonly #dependencies: BrowserActionExecutorDependencies;
  #primaryModifier: { value?: Promise<number> } = {};

  constructor(dependencies: BrowserActionExecutorDependencies) {
    this.#dependencies = dependencies;
  }

  #scoped(signal: AbortSignal): BrowserActionExecutor {
    const scoped = new BrowserActionExecutor({
      ...this.#dependencies,
      transport: withDebuggerSignal(this.#dependencies.transport, signal),
    });
    scoped.#primaryModifier = this.#primaryModifier;
    return scoped;
  }

  settle(tabId: number, signal: AbortSignal, timeoutMs: number): Promise<void> {
    return this.#scoped(signal).#settle(tabId, signal, timeoutMs);
  }

  async #settle(tabId: number, signal: AbortSignal, timeoutMs: number): Promise<void> {
    throwIfAborted(signal);
    const snapshot = await this.#dependencies.sessions.ensure(tabId, signal);
    await this.#waitForDomStable(snapshot.root, timeoutMs, POST_ACTION_SETTLE_QUIET_MS, signal);
  }

  measureScrollTarget(
    tabId: number,
    target: string,
    signal: AbortSignal,
  ): Promise<BrowserScrollTargetSize | undefined> {
    return this.#scoped(signal).#measureScrollTarget(tabId, target, signal);
  }

  async #measureScrollTarget(
    tabId: number,
    target: string,
    signal: AbortSignal,
  ): Promise<BrowserScrollTargetSize | undefined> {
    throwIfAborted(signal);
    const snapshot = await this.#dependencies.sessions.ensure(tabId, signal);
    if (target === 'viewport') {
      const viewport = await this.#viewport(snapshot.root);
      return viewport.width > 0 && viewport.height > 0
        ? { width: viewport.width, height: viewport.height }
        : undefined;
    }
    const prepared = await this.#resolveElementTarget(snapshot, target, tabId);
    const state = await this.#readElementScrollState(prepared);
    return state?.clientWidth !== undefined &&
      state.clientWidth > 0 &&
      state.clientHeight !== undefined &&
      state.clientHeight > 0
      ? { width: state.clientWidth, height: state.clientHeight }
      : undefined;
  }

  execute(
    call: ParsedBrowserToolCall,
    signal: AbortSignal,
    context: BrowserActionExecutionContext = {},
  ): Promise<BrowserActionResult> {
    return this.#scoped(signal).#execute(call, signal, context);
  }

  async #execute(
    call: ParsedBrowserToolCall,
    signal: AbortSignal,
    context: BrowserActionExecutionContext = {},
  ): Promise<BrowserActionResult> {
    throwIfAborted(signal);
    const tabId = (call.arguments as { readonly tabId: number }).tabId;
    let pageResult: Awaited<ReturnType<BrowserPageActionPort['performAction']>> | null = null;
    if (context.revealTarget !== false) {
      try {
        pageResult = await this.#performPageAction(call, tabId);
      } catch (error) {
        if (isFatalDebuggerError(error, signal)) throw error;
      }
    }
    if (pageResult?.applied) {
      const { url, ...data } = pageResult;
      return {
        tabId,
        url,
        data,
        observation: {
          targetPresent: null,
        },
      };
    }
    if (call.operation === 'wait') {
      const value = input<{
        condition: 'load' | 'network_idle' | 'dom_stable' | 'delay';
        timeoutMs: number;
      }>(call);
      if (value.condition === 'delay') {
        await this.#delay(value.timeoutMs, signal);
        return {
          tabId,
          url: null,
          data: { action: 'wait', condition: 'delay', completed: true },
          observation: { targetPresent: null },
        };
      }
    }
    const snapshot = await this.#dependencies.sessions.ensure(tabId, signal);
    let data: Readonly<Record<string, unknown>>;
    let targetPresent: boolean | null = null;
    let targetState: readonly string[] | undefined;
    let observedTarget: ObservedElementRefState | undefined;
    let stateChanges: readonly Readonly<{ ref: string; state: readonly string[] }>[] | undefined;
    let actionFailure: BrowserActionResult['failure'];

    switch (call.operation) {
      case 'paste_image': {
        const value = input<{ tabId: number; ref: string; assetId: string }>(call);
        const attachments = this.#dependencies.attachments;
        if (!attachments) {
          throw new BrowserActionError(
            'ASSET_NOT_AVAILABLE',
            'Browser image delivery is unavailable.',
          );
        }
        const attachment = await attachments.get(value.assetId);
        const mimeType = attachment?.mimeType.toLowerCase() ?? '';
        if (
          !attachment ||
          !IMAGE_POLICY.acceptedMimeTypes.some((accepted) => accepted === mimeType) ||
          attachment.byteSize <= 0 ||
          attachment.byteSize > IMAGE_POLICY.maxBytesPerImage ||
          attachment.byteSize !== attachment.blob.size ||
          attachment.blob.type.toLowerCase() !== mimeType
        ) {
          throw new BrowserActionError(
            'ASSET_NOT_AVAILABLE',
            'The requested image asset is unavailable or invalid.',
          );
        }
        throwIfAborted(signal);
        const target = await this.#prepareElementTarget(snapshot, value.ref, tabId);
        await this.#showPointer(tabId, target.point, target.point, 'click');
        const bytes = new Uint8Array(await attachment.blob.arrayBuffer());
        throwIfAborted(signal);
        const base64 = bytesToBase64(bytes);
        const extension =
          mimeType === 'image/jpeg'
            ? 'jpg'
            : mimeType === 'image/webp'
              ? 'webp'
              : mimeType === 'image/gif'
                ? 'gif'
                : 'png';
        const fileName =
          attachment.fileName?.trim().slice(0, 200) || `chatbrowserx-screenshot.${extension}`;
        data = await this.#withElementObject(
          target.session,
          target.reference.backendNodeId,
          async (objectId) => {
            if (!objectId) {
              throw new BrowserActionError(
                'UNSUPPORTED_ACTION',
                'The paste target is unavailable.',
              );
            }
            const response =
              await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
                target.session,
                'Runtime.callFunctionOn',
                {
                  objectId,
                  functionDeclaration: PASTE_IMAGE_FUNCTION,
                  arguments: [{ value: base64 }, { value: mimeType }, { value: fileName }],
                  awaitPromise: true,
                  returnByValue: true,
                  silent: true,
                  userGesture: true,
                },
              );
            const pasted = response.result.value as
              | {
                  readonly dispatched?: unknown;
                  readonly strategy?: unknown;
                  readonly fileCount?: unknown;
                  readonly handled?: unknown;
                  readonly verified?: unknown;
                  readonly mutations?: unknown;
                  readonly addedElements?: unknown;
                  readonly localChanged?: unknown;
                  readonly previewCount?: unknown;
                }
              | undefined;
            if (
              response.exceptionDetails !== undefined ||
              pasted?.dispatched !== true ||
              pasted.fileCount !== 1 ||
              (pasted.strategy !== 'clipboard_event' && pasted.strategy !== 'file_input')
            ) {
              throw new BrowserActionError(
                'UNSUPPORTED_ACTION',
                'The target did not accept the pasted image.',
              );
            }
            if (pasted.verified === true) {
              return {
                action: 'paste_image',
                dispatched: true,
                strategy: pasted.strategy,
                fileCount: 1,
                handled: pasted.handled === true,
                verified: true,
                mutations:
                  typeof pasted.mutations === 'number' && Number.isSafeInteger(pasted.mutations)
                    ? pasted.mutations
                    : 0,
                previewCount:
                  typeof pasted.previewCount === 'number' &&
                  Number.isSafeInteger(pasted.previewCount)
                    ? pasted.previewCount
                    : 0,
              };
            } else {
              const fileChooserPaste =
                pasted.strategy === 'clipboard_event'
                  ? await this.#pasteImageThroughFileChooser(
                      snapshot,
                      target,
                      objectId,
                      base64,
                      mimeType,
                      fileName,
                      signal,
                    )
                  : { attempted: false as const };
              if (fileChooserPaste.data) {
                return { action: 'paste_image', ...fileChooserPaste.data };
              } else if (fileChooserPaste.attempted) {
                throw new BrowserActionError(
                  'ATTACHMENT_VERIFICATION_FAILED',
                  'The editor handled the image paste, but no attachment preview change was measured.',
                );
              } else {
                const nativePaste = await this.#pasteImageFromSystemClipboard(
                  target,
                  objectId,
                  base64,
                  mimeType,
                  signal,
                );
                if (!nativePaste) {
                  throw new BrowserActionError(
                    'ATTACHMENT_VERIFICATION_FAILED',
                    'The editor handled the image paste, but no attachment preview change was measured.',
                  );
                }
                return { action: 'paste_image', ...nativePaste };
              }
            }
          },
        );
        targetPresent = true;
        break;
      }
      case 'click': {
        const value = input<{
          tabId: number;
          ref: string;
          button: 'left' | 'right' | 'middle';
          count: 1 | 2;
        }>(call);
        const target = await this.#prepareElementTarget(snapshot, value.ref, tabId);
        const selectableBefore =
          value.button === 'left' &&
          value.count === 1 &&
          target.reference.actions.includes('set_checked')
            ? await this.#readRefStates(target, tabId, value.ref)
            : undefined;
        const selectedBefore = readSelectionState(
          selectableBefore?.target?.state ?? target.reference.state,
        );
        const actionPoint = await this.#actionablePoint(target);
        const pointerPoint = await this.#pointerPoint(snapshot, target.session, actionPoint);
        await this.#showPointer(
          tabId,
          pointerPoint,
          pointerPoint,
          value.count === 2 ? 'double_click' : 'click',
        );
        await this.#click(target.session, actionPoint, value.button, value.count);
        const expectedSelection =
          selectableBefore !== undefined && selectedBefore !== undefined
            ? expectedSelectionAfterClick(
                selectableBefore.target?.role ?? target.reference.role,
                selectedBefore,
              )
            : undefined;
        let strategy = 'pointer';
        let observed: RefStateObservation =
          expectedSelection === undefined
            ? await this.#readRefStates(target, tabId, value.ref).catch((error: unknown) => {
                if (isFatalDebuggerError(error, signal)) throw error;
                return { rebound: false, changes: [] };
              })
            : await this.#waitForSelectionState(
                target,
                tabId,
                value.ref,
                expectedSelection,
                signal,
              );
        const afterPointerState = readSelectionState(observed.target?.state ?? []);
        if (
          expectedSelection !== undefined &&
          afterPointerState !== undefined &&
          afterPointerState !== expectedSelection &&
          !observed.rebound &&
          (await this.#clickElementByRef(snapshot, tabId, value.ref))
        ) {
          strategy = 'dom_fallback';
          observed = await this.#waitForSelectionState(
            target,
            tabId,
            value.ref,
            expectedSelection,
            signal,
          );
        }
        if (
          expectedSelection !== undefined &&
          readSelectionState(observed.target?.state ?? []) !== expectedSelection
        ) {
          throw new BrowserActionError(
            'ACTION_STATE_MISMATCH',
            'The clicked selection state did not settle.',
          );
        }
        observedTarget = observed.target;
        stateChanges = observed.changes;
        targetState = observed.target?.state;
        data = {
          action: 'click',
          dispatched: true,
          button: value.button,
          count: value.count,
          verified: 'target_remeasured',
          ...(expectedSelection === undefined
            ? {}
            : {
                strategy,
                selectionVerified:
                  readSelectionState(observed.target?.state ?? []) === expectedSelection,
              }),
        };
        targetPresent = true;
        break;
      }
      case 'set_checked': {
        const value = input<{ tabId: number; ref: string; checked: boolean }>(call);
        const selected = await this.#setChecked(snapshot, tabId, value.ref, value.checked, signal);
        observedTarget = selected.target;
        stateChanges = selected.changes;
        targetState = selected.state;
        data = {
          action: 'set_checked',
          dispatched: selected.dispatched,
          requested: selected.requested,
          verified: true,
          strategy: selected.strategy,
        };
        targetPresent = true;
        break;
      }
      case 'set_checked_many': {
        const value = input<{
          tabId: number;
          items: readonly { readonly ref: string; readonly checked: boolean }[];
        }>(call);
        const completedItems: SetCheckedExecutionResult[] = [];
        const changesByRef = new Map<string, readonly string[]>();
        let failedIndex: number | undefined;
        for (const [index, item] of value.items.entries()) {
          throwIfAborted(signal);
          try {
            const selected = await this.#setChecked(
              snapshot,
              tabId,
              item.ref,
              item.checked,
              signal,
            );
            completedItems.push(selected);
            observedTarget = selected.target;
            targetState = selected.state;
            for (const change of selected.changes) changesByRef.set(change.ref, change.state);
          } catch (error) {
            if (isFatalDebuggerError(error, signal)) {
              throw error;
            }
            failedIndex = index;
            actionFailure = {
              code:
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                typeof error.code === 'string'
                  ? error.code
                  : 'BROWSER_OPERATION_FAILED',
              ...(error instanceof BrowserActionError && error.stage !== undefined
                ? { stage: error.stage }
                : {}),
            };
            break;
          }
        }
        stateChanges = [...changesByRef].map(([ref, state]) => ({
          ref,
          state,
        }));
        data = {
          action: 'set_checked_many',
          complete: actionFailure === undefined,
          completedItems: completedItems.map((item) => ({
            ref: item.ref,
            requested: item.requested,
            actual: item.actual,
            dispatched: item.dispatched,
            strategy: item.strategy,
            state: item.state,
            changes: item.changes,
          })),
          ...(failedIndex === undefined ? {} : { failedIndex }),
          ...(actionFailure === undefined ? {} : { failure: actionFailure }),
        };
        targetPresent = completedItems.length > 0;
        break;
      }
      case 'type': {
        const value = input<{
          tabId: number;
          ref: string;
          text: string;
          replace: boolean;
          submit: boolean;
        }>(call);
        const target = await this.#prepareElementTarget(snapshot, value.ref, tabId);
        const targetSession = target.session;
        const editorInfo = await this.#editorTargetInfo(target);
        const trustedInput = editorInfo.editor;
        const before = normalizeInputValue(editorInfo.value);
        let verifiedValue: string;
        const pointerPoint = await this.#pointerPoint(snapshot, targetSession, target.point);
        await this.#showPointer(tabId, pointerPoint, pointerPoint, 'click');
        await this.#dependencies.transport.send(targetSession, 'DOM.focus', {
          backendNodeId: target.reference.backendNodeId,
        });
        await this.#assertTargetFocused(target);
        if (value.replace) {
          await this.#selectAll(targetSession);
          if (value.text.length === 0) {
            await this.#dispatchKey(targetSession, {
              kind: 'key',
              key: 'Backspace',
              code: 'Backspace',
              modifiers: 0,
            });
          }
        }
        if (value.text.length > 0) {
          if (editorInfo.custom) {
            await this.#insertFocusedText(
              targetSession,
              value.text,
              value.replace,
              editorInfo.custom,
              target,
            );
          } else {
            await this.#dependencies.transport.send(targetSession, 'Input.insertText', {
              text: value.text,
            });
          }
        }
        if (trustedInput) {
          verifiedValue = await this.#verifyTrustedInput(
            targetSession,
            value.text,
            value.replace,
            before,
            signal,
            target,
          );
        } else {
          const observed = await this.#editorTargetInfo(target);
          verifiedValue = normalizeInputValue(observed.value);
          if (!verifiesInput(verifiedValue, value.text, value.replace, before)) {
            throw new BrowserActionError(
              'TYPE_VERIFICATION_FAILED',
              'The target did not retain the requested text.',
              'readback',
            );
          }
        }
        let submissionState: 'verified' | 'unverified' | undefined;
        if (value.submit) {
          const beforeSubmitUrl = await this.#currentUrl(snapshot.root);
          if (trustedInput && value.text.length > 0) {
            await this.#settleSubmissionEditor(target, value.text, value.replace, before, signal);
          }
          await this.#dispatchKey(targetSession, {
            kind: 'key',
            key: 'Enter',
            code: 'Enter',
            modifiers: 0,
          });
          submissionState = await this.#verifySubmittedInput(
            target,
            value.text,
            value.replace,
            before,
            beforeSubmitUrl,
            snapshot.root,
            signal,
          );
        }
        data = {
          action: 'type',
          dispatched: true,
          replaced: value.replace,
          submitted: value.submit,
          ...(value.submit
            ? {
                submissionVerified: submissionState === 'verified',
                submissionState,
                ...(submissionState === 'unverified' ? { needsInspect: true } : {}),
              }
            : {}),
          strategy: trustedInput ? 'trusted_input' : 'cdp_ref',
          verified: !value.submit || submissionState === 'verified',
          verification: inputVerification(verifiedValue, value.text),
        };
        targetPresent = true;
        break;
      }
      case 'keypress': {
        const value = input<{ tabId: number; keys: string }>(call);
        const chord = parseKeyChord(value.keys);
        if (chord.kind === 'history') await this.#navigateHistory(snapshot.root, chord.direction);
        else await this.#dispatchKey(snapshot.root, chord);
        data = { action: 'keypress', dispatched: true, keys: value.keys };
        break;
      }
      case 'scroll': {
        const value = input<{
          tabId: number;
          target: string;
          deltaX: number;
          deltaY: number;
        }>(call);
        const viewport = await this.#viewport(snapshot.root);
        const prepared =
          value.target === 'viewport'
            ? null
            : await this.#prepareElementTarget(
                snapshot,
                value.target,
                tabId,
                true,
                context.revealTarget !== false,
              );
        const point = prepared?.point ?? {
          x: viewport.width / 2,
          y: viewport.height / 2,
        };
        if (prepared) {
          const pointerPoint = await this.#pointerPoint(snapshot, prepared.session, point);
          await this.#showPointer(tabId, pointerPoint, pointerPoint, 'move');
          const nativeScroll = context.containingTarget !== undefined;
          let elementScroll: ElementScrollResult | undefined;
          if (nativeScroll) {
            // A nested document may delegate scrolling to its owner. Direct DOM writes can
            // appear to move it while bypassing that coordination; measure, then use a wheel.
            const before = await this.#readElementScrollState(prepared);
            if (before) {
              elementScroll = {
                ...before,
                beforeX: before.x,
                beforeY: before.y,
                ...(before.contentKey === undefined ? {} : { beforeContentKey: before.contentKey }),
              };
            }
          } else {
            elementScroll = await this.#scrollElement(prepared, value.deltaX, value.deltaY);
          }
          if (elementScroll) {
            let current: ElementScrollState = elementScroll;
            let strategy = 'element';
            const initialDeltaX = current.x - elementScroll.beforeX;
            const initialDeltaY = current.y - elementScroll.beforeY;
            let remainingDeltaX = this.#consumeRequestedScrollDelta(value.deltaX, initialDeltaX);
            let remainingDeltaY = this.#consumeRequestedScrollDelta(value.deltaY, initialDeltaY);
            const initialContentChanged =
              elementScroll.beforeContentKey !== undefined &&
              current.contentKey !== undefined &&
              elementScroll.beforeContentKey !== current.contentKey;
            const atRequestedBoundary = this.#atRequestedScrollBoundary(
              current,
              value.deltaX,
              value.deltaY,
            );
            const initialProgress =
              initialDeltaX !== 0 || initialDeltaY !== 0 || initialContentChanged;
            let ownerMovement:
              | {
                  readonly target: string;
                  readonly actualDeltaX: number;
                  readonly actualDeltaY: number;
                }
              | undefined;
            if (nativeScroll || atRequestedBoundary || !initialProgress) {
              strategy = nativeScroll
                ? 'element_wheel'
                : atRequestedBoundary && initialProgress
                  ? 'element_boundary_wheel'
                  : 'element_wheel_fallback';
              let readOwner:
                (() => Promise<Pick<ElementScrollState, 'x' | 'y'> | undefined>) | undefined;
              if (context.containingTarget !== undefined) {
                try {
                  if (context.containingTarget === 'viewport') {
                    readOwner = async () => {
                      const { pageX: x, pageY: y } = await this.#viewport(snapshot.root);
                      return { x, y };
                    };
                  } else {
                    const parent = await this.#resolveElementTarget(
                      snapshot,
                      context.containingTarget,
                      tabId,
                    );
                    readOwner = () => this.#readElementScrollState(parent);
                  }
                } catch (error) {
                  if (isFatalDebuggerError(error, signal)) {
                    throw error;
                  }
                }
              }
              const ownerBefore = await readOwner?.().catch(() => undefined);
              await this.#dependencies.transport.send(
                prepared.session,
                'Input.dispatchMouseEvent',
                {
                  type: 'mouseWheel',
                  x: point.x,
                  y: point.y,
                  deltaX: remainingDeltaX === 0 ? value.deltaX : remainingDeltaX,
                  deltaY: remainingDeltaY === 0 ? value.deltaY : remainingDeltaY,
                },
              );
              const immediate = current;
              let ownerAfter = ownerBefore;
              current =
                (await this.#waitForElementScrollChange(prepared, immediate, signal, async () => {
                  ownerAfter = await readOwner?.().catch(() => undefined);
                  return (
                    ownerBefore !== undefined &&
                    ownerAfter !== undefined &&
                    (ownerAfter.x !== ownerBefore.x || ownerAfter.y !== ownerBefore.y)
                  );
                })) ?? current;
              const ownerDeltaX = ownerAfter && ownerBefore ? ownerAfter.x - ownerBefore.x : 0;
              const ownerDeltaY = ownerAfter && ownerBefore ? ownerAfter.y - ownerBefore.y : 0;
              const ownerMovedInRequestedDirection =
                (value.deltaX !== 0 && Math.sign(ownerDeltaX) === Math.sign(value.deltaX)) ||
                (value.deltaY !== 0 && Math.sign(ownerDeltaY) === Math.sign(value.deltaY));
              ownerMovement =
                context.containingTarget !== undefined && ownerMovedInRequestedDirection
                  ? {
                      target: context.containingTarget,
                      actualDeltaX: ownerDeltaX,
                      actualDeltaY: ownerDeltaY,
                    }
                  : undefined;
              remainingDeltaX = this.#consumeRequestedScrollDelta(
                remainingDeltaX,
                current.x - immediate.x,
              );
              remainingDeltaY = this.#consumeRequestedScrollDelta(
                remainingDeltaY,
                current.y - immediate.y,
              );
              remainingDeltaX = this.#consumeRequestedScrollDelta(remainingDeltaX, ownerDeltaX);
              remainingDeltaY = this.#consumeRequestedScrollDelta(remainingDeltaY, ownerDeltaY);
            }
            const contentChanged =
              elementScroll.beforeContentKey !== undefined &&
              current.contentKey !== undefined &&
              elementScroll.beforeContentKey !== current.contentKey;
            const beforeMaxX = elementScroll.beforeMaxX ?? elementScroll.maxX;
            const beforeMaxY = elementScroll.beforeMaxY ?? elementScroll.maxY;
            const extentChanged = current.maxX !== beforeMaxX || current.maxY !== beforeMaxY;
            const stillAtBoundary = this.#atRequestedScrollBoundary(
              current,
              value.deltaX,
              value.deltaY,
            );
            const loadedMore =
              atRequestedBoundary && (contentChanged || extentChanged || !stillAtBoundary);
            const boundaryVerified =
              atRequestedBoundary && !initialProgress && !loadedMore && ownerMovement === undefined;
            const needsBoundaryProbe = atRequestedBoundary && initialProgress && !loadedMore;
            const actualDeltaX = value.deltaX - remainingDeltaX;
            const actualDeltaY = value.deltaY - remainingDeltaY;
            const requestedDeltaApplied = remainingDeltaX === 0 && remainingDeltaY === 0;
            data = {
              action: 'scroll',
              dispatched: true,
              strategy,
              deltaX: value.deltaX,
              deltaY: value.deltaY,
              moved:
                actualDeltaX !== 0 ||
                actualDeltaY !== 0 ||
                contentChanged ||
                extentChanged ||
                ownerMovement !== undefined,
              actualDeltaX,
              actualDeltaY,
              remainingDeltaX,
              remainingDeltaY,
              requestedDeltaApplied,
              segments: 1,
              contentChanged,
              extentChanged,
              loadedMore,
              boundaryVerified,
              needsBoundaryProbe,
              ...(ownerMovement === undefined ? {} : { ownerMovement }),
              position: {
                x: current.x,
                y: current.y,
                maxX: current.maxX,
                maxY: current.maxY,
              },
            };
            targetPresent = true;
            break;
          }
        }
        const scrollSession = prepared?.session ?? snapshot.root;
        const before =
          scrollSession === snapshot.root ? viewport : await this.#viewport(scrollSession);
        const beforeBoundary = this.#atRequestedViewportBoundary(
          before,
          value.deltaX,
          value.deltaY,
        );
        const scrollPointer = await this.#pointerPoint(snapshot, scrollSession, point);
        await this.#showPointer(tabId, scrollPointer, scrollPointer, 'move');
        await this.#dependencies.transport.send(scrollSession, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: point.x,
          y: point.y,
          deltaX: value.deltaX,
          deltaY: value.deltaY,
        });
        const after = await this.#waitForViewportChange(
          scrollSession,
          before,
          beforeBoundary,
          signal,
        );
        const actualDeltaX = after.pageX - before.pageX;
        const actualDeltaY = after.pageY - before.pageY;
        const remainingDeltaX = this.#consumeRequestedScrollDelta(value.deltaX, actualDeltaX);
        const remainingDeltaY = this.#consumeRequestedScrollDelta(value.deltaY, actualDeltaY);
        const requestedDeltaApplied = remainingDeltaX === 0 && remainingDeltaY === 0;
        const extentChanged =
          before.extentKnown &&
          after.extentKnown &&
          (before.maxX !== after.maxX || before.maxY !== after.maxY);
        const afterBoundary = this.#atRequestedViewportBoundary(after, value.deltaX, value.deltaY);
        const progressed = actualDeltaX !== 0 || actualDeltaY !== 0 || extentChanged;
        const loadedMore = beforeBoundary && (extentChanged || !afterBoundary);
        const boundaryVerified = beforeBoundary && !progressed && !loadedMore;
        const needsBoundaryProbe = afterBoundary && progressed && !loadedMore;
        data = {
          action: 'scroll',
          dispatched: true,
          strategy: 'viewport_wheel',
          deltaX: value.deltaX,
          deltaY: value.deltaY,
          moved: progressed,
          actualDeltaX,
          actualDeltaY,
          remainingDeltaX,
          remainingDeltaY,
          requestedDeltaApplied,
          segments: 1,
          contentChanged: false,
          extentChanged,
          loadedMore,
          boundaryVerified,
          needsBoundaryProbe,
          position: {
            x: after.pageX,
            y: after.pageY,
            maxX: after.maxX,
            maxY: after.maxY,
          },
        };
        break;
      }
      case 'hover': {
        const value = input<{ tabId: number; ref: string }>(call);
        const target = await this.#prepareElementTarget(snapshot, value.ref, tabId);
        const pointerPoint = await this.#pointerPoint(snapshot, target.session, target.point);
        await this.#showPointer(tabId, pointerPoint, pointerPoint, 'move');
        await this.#dependencies.transport.send(target.session, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: target.point.x,
          y: target.point.y,
          button: 'none',
        });
        data = { action: 'hover', dispatched: true };
        targetPresent = true;
        break;
      }
      case 'select': {
        const value = input<{ tabId: number; ref: string; value: string }>(call);
        const target = await this.#prepareElementTarget(snapshot, value.ref, tabId);
        await this.#withElementObject(
          target.session,
          target.reference.backendNodeId,
          async (objectId) => {
            if (!objectId) {
              throw new BrowserActionError(
                'UNSUPPORTED_ACTION',
                'The select target is unavailable.',
              );
            }
            const response =
              await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
                target.session,
                'Runtime.callFunctionOn',
                {
                  objectId,
                  functionDeclaration: SELECT_FUNCTION,
                  arguments: [{ value: value.value }],
                  awaitPromise: false,
                  returnByValue: true,
                  userGesture: true,
                },
              );
            const result = response.result.value as
              { readonly ok?: unknown; readonly value?: unknown } | undefined;
            if (
              response.exceptionDetails !== undefined ||
              result?.ok !== true ||
              result.value !== value.value
            ) {
              throw new BrowserActionError(
                'ACTION_STATE_MISMATCH',
                'The select element did not retain the requested value.',
              );
            }
          },
        );
        data = { action: 'select', dispatched: true, verified: true };
        targetPresent = true;
        break;
      }
      case 'drag': {
        const value = input<{ tabId: number; fromRef: string; toRef: string }>(call);
        const from = await this.#prepareElementTarget(snapshot, value.fromRef, tabId);
        const to = await this.#prepareElementTarget(snapshot, value.toRef, tabId);
        if (from.session.sessionId !== to.session.sessionId) {
          throw new BrowserActionError(
            'UNSUPPORTED_ACTION',
            'A drag cannot cross browser frame targets.',
          );
        }
        const [remeasuredFrom, remeasuredTo] = await Promise.all([
          this.#remeasureVisibleElementTarget(from),
          this.#remeasureVisibleElementTarget(to),
        ]);
        const [fromPoint, toPoint] = await Promise.all([
          this.#actionablePoint(remeasuredFrom),
          this.#actionablePoint(remeasuredTo),
        ]);
        const [fromPointer, toPointer] = await Promise.all([
          this.#pointerPoint(snapshot, from.session, fromPoint),
          this.#pointerPoint(snapshot, to.session, toPoint),
        ]);
        await this.#showPointer(tabId, toPointer, fromPointer, 'drag');
        await this.#drag(from.session, fromPoint, toPoint);
        data = { action: 'drag', dispatched: true };
        targetPresent = true;
        break;
      }
      case 'wait': {
        const value = input<{
          tabId: number;
          condition: 'load' | 'network_idle' | 'dom_stable' | 'delay';
          timeoutMs: number;
        }>(call);
        await this.#wait(snapshot, value.condition, value.timeoutMs, signal);
        data = { action: 'wait', condition: value.condition, completed: true };
        break;
      }
      case 'click_point': {
        const value = input<{
          tabId: number;
          x: number;
          y: number;
          button: 'left' | 'right';
          count: 1 | 2;
        }>(call);
        if (context?.expectedDocumentEpoch !== undefined) {
          await this.#assertDocumentEpoch(snapshot.root, context.expectedDocumentEpoch);
        }
        const point = { x: value.x, y: value.y };
        await this.#validatePoint(snapshot.root, point);
        await this.#showPointer(tabId, point, point, value.count === 2 ? 'double_click' : 'click');
        await this.#click(snapshot.root, point, value.button, value.count);
        data = {
          action: 'click_point',
          dispatched: true,
          button: value.button,
          count: value.count,
        };
        break;
      }
      case 'drag_point': {
        const value = input<{
          tabId: number;
          fromX: number;
          fromY: number;
          toX: number;
          toY: number;
        }>(call);
        if (context?.expectedDocumentEpoch !== undefined) {
          await this.#assertDocumentEpoch(snapshot.root, context.expectedDocumentEpoch);
        }
        const from = { x: value.fromX, y: value.fromY };
        const to = { x: value.toX, y: value.toY };
        await this.#validatePoint(snapshot.root, from);
        await this.#validatePoint(snapshot.root, to);
        await this.#showPointer(tabId, to, from, 'drag');
        await this.#drag(snapshot.root, from, to);
        data = { action: 'drag_point', dispatched: true };
        break;
      }
      default:
        throw new BrowserActionError('UNSUPPORTED_ACTION', 'This browser action is unsupported.');
    }

    throwIfAborted(signal);
    const url = await this.#currentUrl(snapshot.root);
    return {
      tabId,
      url,
      data,
      observation: {
        targetPresent,
        ...(targetState === undefined ? {} : { state: targetState }),
        ...(observedTarget === undefined
          ? {}
          : {
              target: {
                ref: observedTarget.ref,
                role: observedTarget.role,
                state: observedTarget.state,
              },
            }),
        ...(stateChanges === undefined ? {} : { changes: stateChanges }),
      },
      ...(actionFailure === undefined ? {} : { failure: actionFailure }),
    };
  }

  async #readImagePasteState(
    session: DebuggerSession,
    objectId: string,
  ): Promise<ImagePasteState | undefined> {
    const response =
      await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
        session,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: IMAGE_PASTE_STATE_FUNCTION,
          awaitPromise: false,
          returnByValue: true,
          silent: true,
        },
      );
    return response.exceptionDetails === undefined
      ? parsedImagePasteState(response.result.value)
      : undefined;
  }

  async #withElementObject<T>(
    session: DebuggerSession,
    backendNodeId: number,
    use: (objectId: string | undefined) => Promise<T>,
  ): Promise<T> {
    const resolved = await this.#dependencies.transport.send<Protocol.DOM.ResolveNodeResponse>(
      session,
      'DOM.resolveNode',
      { backendNodeId },
    );
    const objectId = resolved.object.objectId;
    try {
      return await use(objectId);
    } finally {
      if (objectId) {
        await this.#dependencies.transport
          .send(session, 'Runtime.releaseObject', { objectId })
          .catch(() => undefined);
      }
    }
  }

  async #pasteImageThroughFileChooser(
    snapshot: BrowserSessionSnapshot,
    target: PreparedElementTarget,
    objectId: string,
    base64: string,
    mimeType: string,
    fileName: string,
    signal: AbortSignal,
  ): Promise<{
    readonly attempted: boolean;
    readonly data?: Readonly<Record<string, unknown>>;
  }> {
    const probe = await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
      target.session,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: FIND_IMAGE_FILE_INPUT_TRIGGER_FUNCTION,
        arguments: [{ value: mimeType }],
        awaitPromise: false,
        returnByValue: true,
        silent: true,
      },
    );
    const trigger = probe.result.value as
      { readonly found?: unknown; readonly x?: unknown; readonly y?: unknown } | undefined;
    if (
      probe.exceptionDetails !== undefined ||
      trigger?.found !== true ||
      typeof trigger.x !== 'number' ||
      !Number.isFinite(trigger.x) ||
      typeof trigger.y !== 'number' ||
      !Number.isFinite(trigger.y)
    ) {
      return { attempted: false };
    }
    const point = { x: trigger.x, y: trigger.y };
    await this.#validatePoint(target.session, point);
    let interceptAttempted = false;
    let clicked = false;
    let chooser:
      | {
          readonly promise: Promise<number | null>;
          readonly cancel: () => void;
        }
      | undefined;
    try {
      interceptAttempted = true;
      await this.#dependencies.transport.send(
        target.session,
        'Page.setInterceptFileChooserDialog',
        { enabled: true },
      );
      chooser = this.#waitForFileChooser(target.session, signal, 2_000);
      const pointerPoint = await this.#pointerPoint(snapshot, target.session, point);
      await this.#showPointer(target.reference.tabId, pointerPoint, pointerPoint, 'click');
      await this.#click(target.session, point, 'left', 1);
      clicked = true;
      throwIfAborted(signal);
      const backendNodeId = await chooser.promise;
      if (backendNodeId === null) return { attempted: true };
      return await this.#withElementObject(
        target.session,
        backendNodeId,
        async (fileInputObjectId) => {
          if (typeof fileInputObjectId !== 'string' || fileInputObjectId.length === 0) {
            return { attempted: true };
          }
          const response =
            await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
              target.session,
              'Runtime.callFunctionOn',
              {
                objectId: fileInputObjectId,
                functionDeclaration: PASTE_IMAGE_FUNCTION,
                arguments: [
                  { value: base64 },
                  { value: mimeType },
                  { value: fileName },
                  { value: IMAGE_PASTE_SETTLE_TIMEOUT_MS },
                ],
                awaitPromise: true,
                returnByValue: true,
                silent: true,
                userGesture: true,
              },
            );
          const pasted = response.result.value as
            | {
                readonly dispatched?: unknown;
                readonly strategy?: unknown;
                readonly fileCount?: unknown;
                readonly handled?: unknown;
                readonly verified?: unknown;
                readonly mutations?: unknown;
                readonly previewCount?: unknown;
              }
            | undefined;
          if (
            response.exceptionDetails !== undefined ||
            pasted?.dispatched !== true ||
            pasted.strategy !== 'file_input' ||
            pasted.verified !== true
          ) {
            return { attempted: true };
          }
          return {
            attempted: true,
            data: {
              dispatched: true,
              strategy: 'file_input',
              fileCount: 1,
              handled: pasted.handled === true,
              verified: true,
              mutations:
                typeof pasted.mutations === 'number' && Number.isSafeInteger(pasted.mutations)
                  ? pasted.mutations
                  : 0,
              previewCount:
                typeof pasted.previewCount === 'number' && Number.isSafeInteger(pasted.previewCount)
                  ? pasted.previewCount
                  : 0,
            },
          };
        },
      );
    } catch (error) {
      if (isFatalDebuggerError(error, signal)) throw error;
      return { attempted: clicked };
    } finally {
      chooser?.cancel();
      if (interceptAttempted) {
        await this.#dependencies.transport
          .send(target.session, 'Page.setInterceptFileChooserDialog', {
            enabled: false,
          })
          .catch(() => undefined);
      }
    }
  }

  #waitForFileChooser(
    session: DebuggerSession,
    signal: AbortSignal,
    timeoutMs: number,
  ): { readonly promise: Promise<number | null>; readonly cancel: () => void } {
    if (signal.aborted) {
      return {
        promise: Promise.reject(new DOMException('Browser action was aborted.', 'AbortError')),
        cancel: () => undefined,
      };
    }
    let finish: (backendNodeId: number | null, error?: unknown) => void = () => undefined;
    const promise = new Promise<number | null>((resolve, reject) => {
      let done = false;
      const unsubscribe = this.#dependencies.transport.onEvent((source, method, params) => {
        if (
          source.tabId !== session.tabId ||
          source.sessionId !== session.sessionId ||
          method !== 'Page.fileChooserOpened'
        ) {
          return;
        }
        const backendNodeId = params.backendNodeId;
        if (typeof backendNodeId === 'number' && Number.isSafeInteger(backendNodeId)) {
          finish(backendNodeId);
        }
      });
      const unsubscribeDetach = this.#dependencies.transport.onDetach((source) => {
        if (
          source.tabId === session.tabId &&
          (source.sessionId === undefined || source.sessionId === session.sessionId)
        ) {
          finish(null);
        }
      });
      const onAbort = (): void =>
        finish(null, new DOMException('Browser action was aborted.', 'AbortError'));
      const timer = setTimeout(() => finish(null), timeoutMs);
      finish = (backendNodeId, error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        unsubscribeDetach();
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(backendNodeId);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return { promise, cancel: () => finish(null) };
  }

  async #pasteImageFromSystemClipboard(
    target: PreparedElementTarget,
    objectId: string,
    base64: string,
    mimeType: string,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    const before = await this.#readImagePasteState(target.session, objectId);
    if (!before) return undefined;
    const staged = await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
      target.session,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: STAGE_SYSTEM_CLIPBOARD_IMAGE_FUNCTION,
        arguments: [{ value: base64 }, { value: mimeType }],
        awaitPromise: true,
        returnByValue: true,
        silent: true,
        userGesture: true,
      },
    );
    const stageResult = staged.result.value as { readonly staged?: unknown } | undefined;
    if (staged.exceptionDetails !== undefined || stageResult?.staged !== true) return undefined;
    throwIfAborted(signal);
    await this.#dependencies.transport.send(target.session, 'DOM.focus', {
      backendNodeId: target.reference.backendNodeId,
    });
    const modifiers = await this.#getPrimaryModifier();
    let pasteKeyDownFailed = false;
    try {
      await this.#dependencies.transport.send(target.session, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'v',
        code: 'KeyV',
        modifiers,
        windowsVirtualKeyCode: 86,
        nativeVirtualKeyCode: 86,
        commands: ['Paste'],
      });
    } catch (error) {
      pasteKeyDownFailed = true;
      throw error;
    } finally {
      await this.#dependencies.transport
        .send(target.session, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'v',
          code: 'KeyV',
          modifiers,
          windowsVirtualKeyCode: 86,
          nativeVirtualKeyCode: 86,
        })
        .catch((cleanupError: unknown) => {
          if (!pasteKeyDownFailed) throw cleanupError;
        });
    }

    const deadline = Date.now() + IMAGE_PASTE_SETTLE_TIMEOUT_MS;
    do {
      throwIfAborted(signal);
      const after = await this.#readImagePasteState(target.session, objectId);
      if (after && !after.pendingUpload && hasImagePasteEvidence(before, after)) {
        return {
          dispatched: true,
          strategy: 'system_clipboard',
          fileCount: 1,
          handled: true,
          verified: true,
          clipboardChanged: true,
          mutations: Math.max(0, after.elementCount - before.elementCount),
          previewCount: Math.max(
            1,
            after.previewCount - before.previewCount,
            after.mediaCount - before.mediaCount,
          ),
        };
      }
      if (Date.now() >= deadline) break;
      await this.#delay(Math.min(IMAGE_PASTE_POLL_INTERVAL_MS, deadline - Date.now()), signal);
    } while (Date.now() < deadline);
    return undefined;
  }

  async #setChecked(
    snapshot: BrowserSessionSnapshot,
    tabId: number,
    ref: string,
    checked: boolean,
    signal: AbortSignal,
  ): Promise<SetCheckedExecutionResult> {
    const target = await this.#prepareElementTarget(snapshot, ref, tabId);
    const before = await this.#readRefStates(target, tabId, ref);
    const beforeTarget = before.target;
    const role = beforeTarget?.role ?? target.reference.role;
    if (!target.reference.actions.includes('set_checked')) {
      throw new BrowserActionError('UNSUPPORTED_ACTION', 'The ref does not advertise set_checked.');
    }
    if (role === 'radio' && !checked) {
      throw new BrowserActionError(
        'UNSUPPORTED_ACTION',
        'A radio target can only be selected; choose another radio to clear it.',
      );
    }
    const current = readSelectionState(beforeTarget?.state ?? target.reference.state);
    let dispatched = false;
    let strategy = 'already_set';
    let after = before;
    if (current !== checked && !(current === undefined && !checked)) {
      const actionPoint = await this.#actionablePoint(target);
      const pointerPoint = await this.#pointerPoint(snapshot, target.session, actionPoint);
      await this.#showPointer(tabId, pointerPoint, pointerPoint, 'click');
      await this.#click(target.session, actionPoint, 'left', 1);
      dispatched = true;
      strategy = 'pointer';
      after = await this.#waitForSelectionState(target, tabId, ref, checked, signal);
      const afterPointerState = readSelectionState(after.target?.state ?? []);
      if (
        afterPointerState !== undefined &&
        afterPointerState !== checked &&
        !after.rebound &&
        (await this.#clickElementByRef(snapshot, tabId, ref))
      ) {
        strategy = 'dom_fallback';
        after = await this.#waitForSelectionState(target, tabId, ref, checked, signal);
      }
    }
    const observedTarget = after.target ?? beforeTarget;
    const state = observedTarget?.state ?? [];
    const actual = readSelectionState(state);
    if (actual !== checked || observedTarget === undefined) {
      throw new BrowserActionError(
        'ACTION_STATE_MISMATCH',
        actual === undefined
          ? 'The requested selection state could not be observed.'
          : 'The requested selection state did not settle.',
      );
    }
    return {
      ref,
      requested: checked,
      actual,
      dispatched,
      strategy,
      state,
      target: observedTarget,
      changes: after.changes,
    };
  }

  async #readRefStates(
    target: PreparedElementTarget,
    tabId: number,
    ref: string,
    getStateObjectId?: () => Promise<string | undefined>,
  ): Promise<RefStateObservation> {
    let targetedError: unknown;
    try {
      const targeted = await this.#readTargetRefState(target, tabId, ref, getStateObjectId);
      if (targeted !== undefined) return targeted;
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      targetedError = error;
    }

    try {
      const refreshed = await this.#refreshRefStates(target, tabId, ref);
      if (refreshed.target !== undefined) return refreshed;
      throw new ElementRefStoreError(
        'STALE_REF',
        'The element was replaced and could not be identified unambiguously.',
      );
    } catch (error) {
      if (
        error instanceof ElementRefStoreError ||
        error instanceof BrowserActionError ||
        isFatalDebuggerError(error)
      ) {
        throw error;
      }
      void targetedError;
      throw new BrowserActionError(
        'ACTION_STATE_UNAVAILABLE',
        'The browser could not read the current element state.',
      );
    }
  }

  async #readTargetRefState(
    target: PreparedElementTarget,
    tabId: number,
    ref: string,
    getStateObjectId?: () => Promise<string | undefined>,
  ): Promise<RefStateObservation | undefined> {
    const reference = this.#dependencies.refs.resolve(ref, tabId);
    const stateBackendNodeId = reference.stateBackendNodeId ?? reference.backendNodeId;
    const partial =
      await this.#dependencies.transport.send<Protocol.Accessibility.GetPartialAXTreeResponse>(
        target.session,
        'Accessibility.getPartialAXTree',
        {
          backendNodeId: stateBackendNodeId,
          fetchRelatives: false,
        },
      );
    if (!Array.isArray(partial.nodes)) return undefined;

    let selected = partialAxSelectionState(partial, stateBackendNodeId, reference.role);
    if (selected === undefined) {
      const readSelection = async (objectId: string | undefined): Promise<boolean | undefined> => {
        if (!objectId) return undefined;
        const runtime =
          await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
            target.session,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: READ_SELECTION_STATE_FUNCTION,
              arguments: [{ value: reference.role }],
              returnByValue: true,
              silent: true,
            },
          );
        return runtimeSelectionState(runtime);
      };
      selected = getStateObjectId
        ? await readSelection(await getStateObjectId())
        : await this.#withElementObject(target.session, stateBackendNodeId, readSelection);
    }
    if (selected === undefined) return undefined;

    const observations = this.#dependencies.refs.updateObservedStates(tabId, [
      {
        frameTargetId: reference.frameTargetId,
        documentFrameId: reference.documentFrameId,
        loaderId: reference.loaderId,
        backendNodeId: reference.backendNodeId,
        ...(reference.stateBackendNodeId === undefined
          ? {}
          : { stateBackendNodeId: reference.stateBackendNodeId }),
        role: reference.role,
        name: reference.name,
        ...(reference.semanticLocator === undefined
          ? {}
          : { semanticLocator: reference.semanticLocator }),
        state: selectionState(reference.state, reference.role, selected),
        actions: reference.actions,
        frame: reference.frameTargetId ?? 'main',
      },
    ]);
    const targetObservation = observations.find((observation) => observation.ref === ref);
    return {
      ...(targetObservation === undefined ? {} : { target: targetObservation }),
      rebound: false,
      changes: observations
        .filter(({ changed }) => changed)
        .map(({ ref: changedRef, state }) => ({ ref: changedRef, state })),
    };
  }

  async #refreshRefStates(
    target: PreparedElementTarget,
    tabId: number,
    ref: string,
  ): Promise<RefStateObservation> {
    const beforeBackendNodeId = this.#dependencies.refs.resolve(ref, tabId).backendNodeId;
    const [tree, domSnapshot] = await Promise.all([
      this.#dependencies.transport.send<Protocol.Accessibility.GetFullAXTreeResponse>(
        target.session,
        'Accessibility.getFullAXTree',
      ),
      this.#dependencies.transport.send<Protocol.DOMSnapshot.CaptureSnapshotResponse>(
        target.session,
        'DOMSnapshot.captureSnapshot',
        { computedStyles: [...SEMANTIC_SNAPSHOT_STYLES] },
      ),
    ]);
    const semantic = buildSemanticPageSnapshot({
      axNodes: tree.nodes,
      domSnapshot,
      frame: target.reference.frameTargetId ?? 'main',
    });
    const observedTargets: ObservedElementTarget[] = semantic.targets
      .filter(({ documentFrameId }) => documentFrameId === target.reference.documentFrameId)
      .map((observed) => ({
        frameTargetId: target.reference.frameTargetId,
        documentFrameId: observed.documentFrameId,
        loaderId: target.reference.loaderId,
        backendNodeId: observed.backendNodeId,
        ...(observed.stateBackendNodeId === undefined
          ? {}
          : { stateBackendNodeId: observed.stateBackendNodeId }),
        role: observed.role,
        name: observed.name,
        semanticLocator: observed.semanticLocator,
        state: observed.state,
        actions: observed.actions,
        frame: target.reference.frameTargetId ?? 'main',
      }));
    const observations = this.#dependencies.refs.updateObservedStates(tabId, observedTargets);
    const targetObservation = observations.find((observation) => observation.ref === ref);
    const currentBackendNodeId =
      targetObservation === undefined
        ? beforeBackendNodeId
        : this.#dependencies.refs.resolve(ref, tabId).backendNodeId;
    return {
      ...(targetObservation === undefined ? {} : { target: targetObservation }),
      rebound: currentBackendNodeId !== beforeBackendNodeId,
      changes: observations
        .filter(({ changed }) => changed)
        .map(({ ref: changedRef, state }) => ({ ref: changedRef, state })),
    };
  }

  async #waitForSelectionState(
    target: PreparedElementTarget,
    tabId: number,
    ref: string,
    expected: boolean,
    signal: AbortSignal,
  ): Promise<RefStateObservation> {
    const stateBackendNodeId =
      target.reference.stateBackendNodeId ?? target.reference.backendNodeId;
    let cachedObjectId: string | undefined;
    let resolvedOnce = false;
    const getStateObjectId = async (): Promise<string | undefined> => {
      if (resolvedOnce) return cachedObjectId;
      resolvedOnce = true;
      const resolved = await this.#dependencies.transport.send<Protocol.DOM.ResolveNodeResponse>(
        target.session,
        'DOM.resolveNode',
        { backendNodeId: stateBackendNodeId },
      );
      cachedObjectId = resolved.object.objectId;
      return cachedObjectId;
    };
    try {
      let observed = await this.#readRefStates(target, tabId, ref, getStateObjectId);
      const settleDeadline = Date.now() + SELECTION_SETTLE_TIMEOUT_MS;
      while (
        readSelectionState(observed.target?.state ?? []) !== expected &&
        Date.now() < settleDeadline
      ) {
        await this.#delay(
          Math.min(SELECTION_POLL_INTERVAL_MS, settleDeadline - Date.now()),
          signal,
        );
        observed = await this.#readRefStates(target, tabId, ref, getStateObjectId);
      }
      if (readSelectionState(observed.target?.state ?? []) !== expected) {
        throwIfAborted(signal);
        try {
          const refreshed = await this.#refreshRefStates(target, tabId, ref);
          if (refreshed.target !== undefined) observed = refreshed;
        } catch (error) {
          if (isFatalDebuggerError(error, signal)) throw error;
          // The targeted observation is still useful when an optional full refresh is unavailable.
        }
      }
      return observed;
    } finally {
      if (cachedObjectId) {
        await this.#dependencies.transport
          .send(target.session, 'Runtime.releaseObject', { objectId: cachedObjectId })
          .catch(() => undefined);
      }
    }
  }

  async #clickElementByRef(
    snapshot: BrowserSessionSnapshot,
    tabId: number,
    ref: string,
  ): Promise<boolean> {
    try {
      const reference = this.#dependencies.refs.resolve(ref, tabId);
      const session = this.#sessionForReference(snapshot, reference);
      return await this.#withElementObject(session, reference.backendNodeId, async (objectId) => {
        if (!objectId) return false;
        const response =
          await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
            session,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: CLICK_ELEMENT_FUNCTION,
              awaitPromise: false,
              returnByValue: true,
              userGesture: true,
            },
          );
        const result = response.result.value as { readonly dispatched?: unknown } | undefined;
        return response.exceptionDetails === undefined && result?.dispatched === true;
      });
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return false;
    }
  }

  async #actionablePoint(target: PreparedElementTarget): Promise<Point> {
    const candidates: readonly Point[] = [
      target.point,
      { x: target.rect.x + target.rect.width * 0.25, y: target.point.y },
      { x: target.rect.x + target.rect.width * 0.75, y: target.point.y },
      { x: target.point.x, y: target.rect.y + target.rect.height * 0.25 },
      { x: target.point.x, y: target.rect.y + target.rect.height * 0.75 },
      {
        x: target.rect.x + target.rect.width * 0.15,
        y: target.rect.y + target.rect.height * 0.15,
      },
      {
        x: target.rect.x + target.rect.width * 0.85,
        y: target.rect.y + target.rect.height * 0.15,
      },
      {
        x: target.rect.x + target.rect.width * 0.15,
        y: target.rect.y + target.rect.height * 0.85,
      },
      {
        x: target.rect.x + target.rect.width * 0.85,
        y: target.rect.y + target.rect.height * 0.85,
      },
    ];
    try {
      return await this.#withElementObject(
        target.session,
        target.reference.backendNodeId,
        async (objectId) => {
          if (!objectId) return target.point;
          const response =
            await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
              target.session,
              'Runtime.callFunctionOn',
              {
                objectId,
                functionDeclaration: FIND_ACTIONABLE_POINT_FUNCTION,
                arguments: [{ value: candidates }],
                returnByValue: true,
                silent: true,
              },
            );
          const index = response.exceptionDetails === undefined ? response.result.value : undefined;
          if (index === -1) {
            throw new BrowserActionError(
              'ACTION_TARGET_OBSCURED',
              'Every measured point inside the target is covered by another element.',
            );
          }
          return typeof index === 'number' && Number.isInteger(index) && candidates[index]
            ? candidates[index]
            : target.point;
        },
      );
    } catch (error) {
      if (error instanceof BrowserActionError || isFatalDebuggerError(error)) throw error;
      return target.point;
    }
  }

  async #resolveElementTarget(
    snapshot: BrowserSessionSnapshot,
    ref: string,
    tabId: number,
  ): Promise<Pick<PreparedElementTarget, 'reference' | 'session'>> {
    const reference = this.#dependencies.refs.resolve(ref, tabId);
    const session = this.#sessionForReference(snapshot, reference);
    let frameTree: Protocol.Page.GetFrameTreeResponse;
    try {
      frameTree = await this.#dependencies.transport.send<Protocol.Page.GetFrameTreeResponse>(
        session,
        'Page.getFrameTree',
      );
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      throw new ElementRefStoreError('STALE_REF', 'The element ref is stale.');
    }
    const loaderId = this.#loaderForFrame(frameTree.frameTree, reference.documentFrameId);
    if (loaderId !== reference.loaderId) {
      throw new ElementRefStoreError('STALE_REF', 'The element ref is stale.');
    }
    return { reference, session };
  }

  async #prepareElementTarget(
    snapshot: BrowserSessionSnapshot,
    ref: string,
    tabId: number,
    allowRefresh = true,
    revealTarget = true,
  ): Promise<PreparedElementTarget> {
    const { reference, session } = await this.#resolveElementTarget(snapshot, ref, tabId);
    try {
      if (revealTarget) {
        await this.#dependencies.transport.send(session, 'DOM.scrollIntoViewIfNeeded', {
          backendNodeId: reference.backendNodeId,
        });
      }
      const [model, metrics] = await Promise.all([
        this.#dependencies.transport.send<Protocol.DOM.GetBoxModelResponse>(
          session,
          'DOM.getBoxModel',
          { backendNodeId: reference.backendNodeId },
        ),
        this.#dependencies.transport.send<Protocol.Page.GetLayoutMetricsResponse>(
          session,
          'Page.getLayoutMetrics',
        ),
      ]);
      const pageBounds = quadRect(model.model.border);
      if (!pageBounds) throw new Error('The element has no visible box.');
      const viewport = resolveCssViewport(metrics);
      if (!viewport) throw new Error('Frame viewport metrics are unavailable.');
      const left = Math.max(0, pageBounds.x);
      const top = Math.max(0, pageBounds.y);
      const right = Math.min(viewport.clientWidth, pageBounds.x + pageBounds.width);
      const bottom = Math.min(viewport.clientHeight, pageBounds.y + pageBounds.height);
      if (right <= left || bottom <= top) {
        if (!revealTarget) {
          return this.#prepareElementTarget(snapshot, ref, tabId, allowRefresh, true);
        }
        throw new Error('The element is outside the frame viewport.');
      }
      const point = {
        x: (left + right) / 2,
        y: (top + bottom) / 2,
      };
      return {
        reference,
        session,
        point,
        rect: { x: left, y: top, width: right - left, height: bottom - top },
      };
    } catch (error) {
      if (error instanceof ElementRefStoreError || isFatalDebuggerError(error)) throw error;
      if (
        allowRefresh &&
        reference.semanticLocator &&
        (await this.#refreshElementReference(session, reference, ref, tabId))
      ) {
        return this.#prepareElementTarget(snapshot, ref, tabId, false, revealTarget);
      }
      throw new ElementRefStoreError('STALE_REF', 'The element ref is stale.');
    }
  }

  /** Re-measures an already prepared element without scrolling so drag endpoints stay accurate. */
  async #remeasureVisibleElementTarget(
    target: PreparedElementTarget,
  ): Promise<PreparedElementTarget> {
    let model: Protocol.DOM.GetBoxModelResponse;
    let metrics: Protocol.Page.GetLayoutMetricsResponse;
    try {
      [model, metrics] = await Promise.all([
        this.#dependencies.transport.send<Protocol.DOM.GetBoxModelResponse>(
          target.session,
          'DOM.getBoxModel',
          { backendNodeId: target.reference.backendNodeId },
        ),
        this.#dependencies.transport.send<Protocol.Page.GetLayoutMetricsResponse>(
          target.session,
          'Page.getLayoutMetrics',
        ),
      ]);
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      throw new ElementRefStoreError('STALE_REF', 'The drag target is no longer available.');
    }
    const pageBounds = quadRect(model.model.border);
    if (!pageBounds) {
      throw new BrowserActionError(
        'POINT_OUT_OF_VIEWPORT',
        'The drag endpoint is no longer visible in the viewport.',
      );
    }
    const viewport = resolveCssViewport(metrics);
    if (!viewport) {
      throw new BrowserActionError(
        'ACTION_STATE_UNAVAILABLE',
        'Frame viewport metrics are unavailable for drag verification.',
      );
    }
    const left = Math.max(0, pageBounds.x);
    const top = Math.max(0, pageBounds.y);
    const right = Math.min(viewport.clientWidth, pageBounds.x + pageBounds.width);
    const bottom = Math.min(viewport.clientHeight, pageBounds.y + pageBounds.height);
    if (right <= left || bottom <= top) {
      throw new BrowserActionError(
        'POINT_OUT_OF_VIEWPORT',
        'The drag endpoint scrolled outside the viewport before dragging.',
      );
    }
    return {
      reference: target.reference,
      session: target.session,
      point: {
        x: (left + right) / 2,
        y: (top + bottom) / 2,
      },
      rect: { x: left, y: top, width: right - left, height: bottom - top },
    };
  }

  async #refreshElementReference(
    session: DebuggerSession,
    reference: ResolvedElementRef,
    ref: string,
    tabId: number,
  ): Promise<boolean> {
    try {
      const [tree, domSnapshot] = await Promise.all([
        this.#dependencies.transport.send<Protocol.Accessibility.GetFullAXTreeResponse>(
          session,
          'Accessibility.getFullAXTree',
        ),
        this.#dependencies.transport.send<Protocol.DOMSnapshot.CaptureSnapshotResponse>(
          session,
          'DOMSnapshot.captureSnapshot',
          {
            computedStyles: [...SEMANTIC_SNAPSHOT_STYLES],
            includeDOMRects: true,
          },
        ),
      ]);
      const semantic = buildSemanticPageSnapshot({
        axNodes: tree.nodes,
        domSnapshot,
        frame: reference.frameTargetId ?? 'main',
      });
      const matches = semantic.targets.filter(
        (target) =>
          target.documentFrameId === reference.documentFrameId &&
          target.semanticLocator === reference.semanticLocator,
      );
      if (matches.length !== 1) return false;
      const [match] = matches;
      if (!match) return false;
      const observations = this.#dependencies.refs.updateObservedStates(tabId, [
        {
          frameTargetId: reference.frameTargetId,
          documentFrameId: match.documentFrameId,
          loaderId: reference.loaderId,
          backendNodeId: match.backendNodeId,
          ...(match.stateBackendNodeId === undefined
            ? {}
            : { stateBackendNodeId: match.stateBackendNodeId }),
          role: match.role,
          name: match.name,
          semanticLocator: match.semanticLocator,
          state: match.state,
          actions: match.actions,
          frame: reference.frameTargetId ?? 'main',
        },
      ]);
      return observations.some((observation) => observation.ref === ref);
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return false;
    }
  }

  #sessionForReference(
    snapshot: BrowserSessionSnapshot,
    reference: ResolvedElementRef,
  ): DebuggerSession {
    if (reference.frameTargetId === null) return snapshot.root;
    const session = snapshot.children.get(reference.frameTargetId)?.session;
    if (!session) throw new ElementRefStoreError('STALE_REF', 'The element ref is stale.');
    return session;
  }

  #loaderForFrame(frameTree: Protocol.Page.FrameTree, frameId: string): string | undefined {
    if (frameTree.frame.id === frameId) return frameTree.frame.loaderId;
    for (const child of frameTree.childFrames ?? []) {
      const loaderId = this.#loaderForFrame(child, frameId);
      if (loaderId) return loaderId;
    }
    return undefined;
  }

  async #editorTargetInfoForObject(
    session: DebuggerSession,
    objectId: string | undefined,
  ): Promise<EditorTargetInfo> {
    if (!objectId) return { editor: false, custom: false, readFailed: true, value: '' };
    const response =
      await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
        session,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: EDITOR_TARGET_INFO_FUNCTION,
          awaitPromise: false,
          returnByValue: true,
        },
      );
    if (response.exceptionDetails !== undefined) {
      return { editor: false, custom: false, readFailed: true, value: '' };
    }
    const value = response.result.value as
      | {
          readonly editor?: unknown;
          readonly custom?: unknown;
          readonly connected?: unknown;
          readonly focused?: unknown;
          readonly value?: unknown;
        }
      | undefined;
    return {
      editor: value?.editor === true,
      custom: value?.custom === true,
      ...(typeof value?.connected === 'boolean' ? { connected: value.connected } : {}),
      ...(typeof value?.focused === 'boolean' ? { focused: value.focused } : {}),
      value: typeof value?.value === 'string' ? clipEditorValue(value.value) : '',
    };
  }

  async #assertDocumentEpoch(
    rootSession: DebuggerSession,
    expectedDocumentEpoch: string,
  ): Promise<void> {
    const frameTree = await this.#dependencies.transport.send<Protocol.Page.GetFrameTreeResponse>(
      rootSession,
      'Page.getFrameTree',
    );
    const currentLoaderId = frameTree.frameTree.frame.loaderId;
    if (currentLoaderId !== expectedDocumentEpoch) {
      throw new BrowserActionError(
        'STALE_SCREENSHOT',
        'The page navigated after the screenshot was captured.',
      );
    }
  }

  async #assertTargetFocused(target: PreparedElementTarget): Promise<void> {
    let focused: boolean | undefined;
    try {
      focused = await this.#withElementObject(
        target.session,
        target.reference.backendNodeId,
        async (objectId) => {
          if (!objectId) return undefined;
          const response =
            await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
              target.session,
              'Runtime.callFunctionOn',
              {
                objectId,
                functionDeclaration: VERIFY_EDITOR_FOCUS_FUNCTION,
                awaitPromise: false,
                returnByValue: true,
              },
            );
          if (response.exceptionDetails !== undefined) return undefined;
          const result = response.result.value as { readonly focused?: unknown } | undefined;
          return typeof result?.focused === 'boolean' ? result.focused : undefined;
        },
      );
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return;
    }
    if (focused === false) {
      throw new BrowserActionError(
        'TYPE_VERIFICATION_FAILED',
        'Focus did not remain on the target input.',
        'focus',
      );
    }
  }

  async #editorTargetInfo(
    target: PreparedElementTarget,
    resolvedObjectId?: string,
  ): Promise<EditorTargetInfo> {
    try {
      if (resolvedObjectId !== undefined) {
        return await this.#editorTargetInfoForObject(target.session, resolvedObjectId);
      }
      return await this.#withElementObject(
        target.session,
        target.reference.backendNodeId,
        async (objectId) => this.#editorTargetInfoForObject(target.session, objectId),
      );
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return { editor: false, custom: false, value: '' };
    }
  }

  async #scrollElement(
    target: PreparedElementTarget,
    deltaX: number,
    deltaY: number,
  ): Promise<ElementScrollResult | undefined> {
    try {
      return await this.#withElementObject(
        target.session,
        target.reference.backendNodeId,
        async (objectId) => {
          if (!objectId) return undefined;
          const response =
            await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
              target.session,
              'Runtime.callFunctionOn',
              {
                objectId,
                functionDeclaration: SCROLL_ELEMENT_FUNCTION,
                arguments: [{ value: deltaX }, { value: deltaY }],
                awaitPromise: false,
                returnByValue: true,
                silent: true,
              },
            );
          const result = response.result.value as
            | {
                readonly found?: unknown;
                readonly beforeX?: unknown;
                readonly beforeY?: unknown;
                readonly beforeMaxX?: unknown;
                readonly beforeMaxY?: unknown;
                readonly afterX?: unknown;
                readonly afterY?: unknown;
                readonly maxX?: unknown;
                readonly maxY?: unknown;
                readonly beforeContentKey?: unknown;
                readonly afterContentKey?: unknown;
              }
            | undefined;
          if (response.exceptionDetails !== undefined || result?.found !== true) return undefined;
          const values = [
            result.beforeX,
            result.beforeY,
            result.afterX,
            result.afterY,
            result.maxX,
            result.maxY,
          ];
          if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
            return undefined;
          }
          return {
            beforeX: result.beforeX as number,
            beforeY: result.beforeY as number,
            ...(typeof result.beforeMaxX === 'number' && Number.isFinite(result.beforeMaxX)
              ? { beforeMaxX: result.beforeMaxX }
              : {}),
            ...(typeof result.beforeMaxY === 'number' && Number.isFinite(result.beforeMaxY)
              ? { beforeMaxY: result.beforeMaxY }
              : {}),
            x: result.afterX as number,
            y: result.afterY as number,
            maxX: result.maxX as number,
            maxY: result.maxY as number,
            ...(typeof result.beforeContentKey === 'string'
              ? { beforeContentKey: result.beforeContentKey }
              : {}),
            ...(typeof result.afterContentKey === 'string'
              ? { contentKey: result.afterContentKey }
              : {}),
          };
        },
      );
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return undefined;
    }
  }

  async #readElementScrollStateForObject(
    session: DebuggerSession,
    objectId: string | undefined,
  ): Promise<ElementScrollState | undefined> {
    if (!objectId) return undefined;
    const response =
      await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
        session,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: READ_SCROLL_STATE_FUNCTION,
          awaitPromise: false,
          returnByValue: true,
          silent: true,
        },
      );
    const result = response.result.value as
      | {
          readonly found?: unknown;
          readonly x?: unknown;
          readonly y?: unknown;
          readonly maxX?: unknown;
          readonly maxY?: unknown;
          readonly clientWidth?: unknown;
          readonly clientHeight?: unknown;
          readonly contentKey?: unknown;
        }
      | undefined;
    if (response.exceptionDetails !== undefined || result?.found !== true) return undefined;
    const values = [result.x, result.y, result.maxX, result.maxY];
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      return undefined;
    }
    return {
      x: result.x as number,
      y: result.y as number,
      maxX: result.maxX as number,
      maxY: result.maxY as number,
      ...(typeof result.clientWidth === 'number' && Number.isFinite(result.clientWidth)
        ? { clientWidth: result.clientWidth }
        : {}),
      ...(typeof result.clientHeight === 'number' && Number.isFinite(result.clientHeight)
        ? { clientHeight: result.clientHeight }
        : {}),
      ...(typeof result.contentKey === 'string' ? { contentKey: result.contentKey } : {}),
    };
  }

  async #readElementScrollState(
    target: Pick<PreparedElementTarget, 'reference' | 'session'>,
    resolvedObjectId?: string,
  ): Promise<ElementScrollState | undefined> {
    try {
      if (resolvedObjectId !== undefined) {
        return await this.#readElementScrollStateForObject(target.session, resolvedObjectId);
      }
      return await this.#withElementObject(
        target.session,
        target.reference.backendNodeId,
        async (objectId) => this.#readElementScrollStateForObject(target.session, objectId),
      );
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return undefined;
    }
  }

  async #waitForElementScrollChange(
    target: PreparedElementTarget,
    before: ElementScrollState,
    signal: AbortSignal,
    parentProgress: () => Promise<boolean>,
  ): Promise<ElementScrollState | undefined> {
    const changed = (current: ElementScrollState): boolean =>
      current.x !== before.x ||
      current.y !== before.y ||
      current.maxX !== before.maxX ||
      current.maxY !== before.maxY ||
      (before.contentKey !== undefined &&
        current.contentKey !== undefined &&
        current.contentKey !== before.contentKey);
    try {
      return await this.#withElementObject(
        target.session,
        target.reference.backendNodeId,
        async (objectId) => {
          let current = await this.#readElementScrollState(target, objectId);
          const deadline = Date.now() + SCROLL_SETTLE_TIMEOUT_MS;
          while (true) {
            const parentChanged = await parentProgress();
            if (
              current === undefined ||
              changed(current) ||
              parentChanged ||
              Date.now() >= deadline
            )
              break;
            await this.#delay(Math.min(SCROLL_POLL_INTERVAL_MS, deadline - Date.now()), signal);
            current = await this.#readElementScrollState(target, objectId);
          }
          return current;
        },
      );
    } catch (error) {
      if (isFatalDebuggerError(error, signal)) throw error;
      return undefined;
    }
  }

  #atRequestedScrollBoundary(state: ElementScrollState, deltaX: number, deltaY: number): boolean {
    if (deltaX === 0 && deltaY === 0) return false;
    const atX =
      deltaX === 0 ||
      (deltaX < 0 && state.x <= SCROLL_BOUNDARY_EPSILON_CSS_PX) ||
      (deltaX > 0 && state.x >= state.maxX - SCROLL_BOUNDARY_EPSILON_CSS_PX);
    const atY =
      deltaY === 0 ||
      (deltaY < 0 && state.y <= SCROLL_BOUNDARY_EPSILON_CSS_PX) ||
      (deltaY > 0 && state.y >= state.maxY - SCROLL_BOUNDARY_EPSILON_CSS_PX);
    return atX && atY;
  }

  #consumeRequestedScrollDelta(remaining: number, observed: number): number {
    if (remaining === 0 || observed === 0 || Math.sign(remaining) !== Math.sign(observed)) {
      return remaining;
    }
    const consumed = Math.min(Math.abs(remaining), Math.abs(observed));
    return remaining - Math.sign(remaining) * consumed;
  }

  async #performPageAction(
    call: ParsedBrowserToolCall,
    tabId: number,
  ): Promise<Awaited<ReturnType<BrowserPageActionPort['performAction']>> | null> {
    const page = this.#dependencies.page;
    if (!page || call.operation !== 'scroll') return null;
    const { target, deltaX, deltaY } = input<{
      target: string;
      deltaX: number;
      deltaY: number;
    }>(call);
    if (target !== 'viewport') return null;
    return page.performAction(tabId, {
      action: 'scroll',
      target,
      deltaX,
      deltaY,
    });
  }

  async #showPointer(tabId: number, to: Point, from: Point, effect: PointerEffect): Promise<void> {
    try {
      const feedback = this.#dependencies.pointer
        .show(tabId, {
          x: to.x,
          y: to.y,
          fromX: from.x,
          fromY: from.y,
          effect,
        })
        .catch(() => undefined);
      let deadline: ReturnType<typeof globalThis.setTimeout> | undefined;
      try {
        await Promise.race([
          feedback,
          new Promise<void>((resolve) => {
            deadline = globalThis.setTimeout(resolve, POINTER_FEEDBACK_DEADLINE_MS);
          }),
        ]);
      } finally {
        if (deadline !== undefined) globalThis.clearTimeout(deadline);
      }
    } catch {
      // Pointer feedback is best-effort and must never cause an action retry.
    }
  }

  #getPrimaryModifier(): Promise<number> {
    if (this.#primaryModifier.value === undefined) {
      const pending = this.#dependencies.platform
        .getOs()
        .then((os) => (os === 'mac' ? 4 : 2))
        .catch((error: unknown) => {
          if (this.#primaryModifier.value === pending) {
            delete this.#primaryModifier.value;
          }
          throw error;
        });
      this.#primaryModifier.value = pending;
    }
    return this.#primaryModifier.value;
  }

  async #selectAll(session: DebuggerSession): Promise<void> {
    const modifiers = await this.#getPrimaryModifier();
    const key = {
      key: 'a',
      code: 'KeyA',
      modifiers,
      windowsVirtualKeyCode: 65,
    };
    let primaryFailed = false;
    try {
      await this.#dependencies.transport.send(session, 'Input.dispatchKeyEvent', {
        ...key,
        type: 'rawKeyDown',
        commands: ['selectAll'],
      });
    } catch (error) {
      primaryFailed = true;
      throw error;
    } finally {
      await this.#dependencies.transport
        .send(session, 'Input.dispatchKeyEvent', {
          ...key,
          type: 'keyUp',
        })
        .catch((cleanupError: unknown) => {
          if (!primaryFailed) throw cleanupError;
        });
    }
  }

  async #insertFocusedText(
    session: DebuggerSession,
    text: string,
    replace: boolean,
    customEditor: boolean,
    target: PreparedElementTarget,
  ): Promise<void> {
    await this.#withElementObject(
      target.session,
      target.reference.backendNodeId,
      async (objectId) => {
        if (!objectId) {
          throw new BrowserActionError(
            'TYPE_VERIFICATION_FAILED',
            'The focused editor could not receive the requested text.',
            'insert',
          );
        }
        const response =
          await this.#dependencies.transport.send<Protocol.Runtime.CallFunctionOnResponse>(
            session,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: INSERT_FOCUSED_TEXT_FUNCTION,
              arguments: [{ value: text }, { value: replace }, { value: customEditor }],
              awaitPromise: false,
              returnByValue: true,
              userGesture: true,
            },
          );
        const result = response.result.value as { readonly dispatched?: unknown } | undefined;
        if (response.exceptionDetails || result?.dispatched !== true) {
          throw new BrowserActionError(
            'TYPE_VERIFICATION_FAILED',
            'The focused editor could not receive the requested text.',
            'insert',
          );
        }
      },
    );
  }

  async #verifyTrustedInput(
    session: DebuggerSession,
    text: string,
    replace: boolean,
    before: string,
    signal: AbortSignal,
    target: PreparedElementTarget,
  ): Promise<string> {
    if (replace) {
      await this.#assertTargetFocused(target);
      await this.#selectAll(session);
      await this.#dispatchKey(session, {
        kind: 'key',
        key: 'ArrowRight',
        code: 'ArrowRight',
        modifiers: 0,
      });
    }
    const expected = normalizeInputValue(text);
    let verified = false;
    let verifiedValue: string | null = null;
    const settleDeadline = Date.now() + INPUT_SETTLE_TIMEOUT_MS;
    const poll = async (resolvedObjectId?: string): Promise<void> => {
      do {
        const exact = await this.#editorTargetInfo(target, resolvedObjectId);
        const candidate = normalizeInputValue(exact.value);
        verified = verifiesInput(candidate, expected, replace, before);
        if (verified) verifiedValue = candidate;
        const focusBelongsToTarget = exact.focused !== false;
        try {
          if (!verified && focusBelongsToTarget) {
            const response =
              await this.#dependencies.transport.send<Protocol.Runtime.EvaluateResponse>(
                session,
                'Runtime.evaluate',
                {
                  expression: FOCUSED_EDITABLE_VALUE_EXPRESSION,
                  returnByValue: true,
                },
              );
            const candidate = evaluatedEditableValue(response);
            verified = verifiesInput(candidate, expected, replace, before);
            if (verified) verifiedValue = candidate ?? before;
          }
        } catch (error) {
          if (isFatalDebuggerError(error, signal)) throw error;
          // Some targets do not expose a usable main execution context; AX remains the fallback.
        }
        if (!verified && focusBelongsToTarget) {
          const tree =
            await this.#dependencies.transport.send<Protocol.Accessibility.GetFullAXTreeResponse>(
              session,
              'Accessibility.getFullAXTree',
            );
          const candidate = focusedEditableValue(tree.nodes);
          verified = verifiesInput(candidate, expected, replace, before);
          if (verified) verifiedValue = candidate ?? before;
        }
        if (verified || Date.now() >= settleDeadline) break;
        await this.#delay(Math.min(INPUT_POLL_INTERVAL_MS, settleDeadline - Date.now()), signal);
      } while (!verified);
    };
    try {
      await this.#withElementObject(target.session, target.reference.backendNodeId, (objectId) =>
        poll(objectId),
      );
    } catch (error) {
      if (isFatalDebuggerError(error, signal)) throw error;
      await poll(undefined);
    }
    if (!verified) {
      throwIfAborted(signal);
    }
    if (!verified) {
      throw new BrowserActionError(
        'TYPE_VERIFICATION_FAILED',
        'The focused editable value did not contain the requested input.',
        'readback',
      );
    }
    return verifiedValue ?? before;
  }

  /** Waits for asynchronous rich-text insertion to settle before the one allowed submit key. */
  async #settleSubmissionEditor(
    target: PreparedElementTarget,
    text: string,
    replace: boolean,
    before: string,
    signal: AbortSignal,
  ): Promise<void> {
    const expected = normalizeInputValue(text);
    const settleDeadline = Date.now() + INPUT_SETTLE_TIMEOUT_MS;
    let previous: string | null = null;
    let stableReads = 0;
    const settled = await (async (): Promise<boolean> => {
      try {
        return await this.#withElementObject(
          target.session,
          target.reference.backendNodeId,
          async (objectId) => {
            for (;;) {
              throwIfAborted(signal);
              const exact = await this.#editorTargetInfo(target, objectId);
              const candidate = normalizeInputValue(exact.value);
              if (
                exact.connected !== false &&
                exact.editor &&
                verifiesInput(candidate, expected, replace, before)
              ) {
                stableReads = candidate === previous ? stableReads + 1 : 1;
                previous = candidate;
                if (stableReads >= 2) {
                  await this.#dependencies.transport.send(target.session, 'DOM.focus', {
                    backendNodeId: target.reference.backendNodeId,
                  });
                  return true;
                }
              } else {
                previous = null;
                stableReads = 0;
              }
              if (Date.now() >= settleDeadline) break;
              await this.#delay(
                Math.min(INPUT_POLL_INTERVAL_MS, settleDeadline - Date.now()),
                signal,
              );
            }
            return false;
          },
        );
      } catch (error) {
        if (isFatalDebuggerError(error, signal)) throw error;
        return false;
      }
    })();
    if (settled) return;
    throw new BrowserActionError(
      'TYPE_VERIFICATION_FAILED',
      'The submitted editable did not stabilize with the requested text.',
      'readback',
    );
  }

  /** Requires submitted text to leave the editable surface or trigger navigation; read errors stay unverified. */
  async #verifySubmittedInput(
    target: PreparedElementTarget,
    text: string,
    replace: boolean,
    before: string,
    beforeSubmitUrl: string | null,
    rootSession: DebuggerSession,
    signal: AbortSignal,
  ): Promise<'verified' | 'unverified'> {
    const navigatedAfterSubmit = async (): Promise<boolean> => {
      if (beforeSubmitUrl === null) return false;
      const currentUrl = await this.#currentUrl(rootSession);
      return currentUrl !== null && currentUrl !== beforeSubmitUrl;
    };
    if (text.length === 0) {
      return (await navigatedAfterSubmit()) ? 'verified' : 'unverified';
    }
    const expected = normalizeInputValue(text);
    const settleDeadline = Date.now() + INPUT_SETTLE_TIMEOUT_MS;
    const outcome = await (async (): Promise<'verified' | 'unverified' | 'unchanged'> => {
      try {
        return await this.#withElementObject(
          target.session,
          target.reference.backendNodeId,
          async (objectId) => {
            if (!objectId) {
              return (await navigatedAfterSubmit()) ? 'verified' : 'unverified';
            }
            let polling = true;
            do {
              throwIfAborted(signal);
              let observed: string;
              try {
                const exact = await this.#editorTargetInfoForObject(target.session, objectId);
                if (exact.readFailed) {
                  return (await navigatedAfterSubmit()) ? 'verified' : 'unverified';
                }
                if (exact.connected === false) return 'verified';
                if (exact.connected === true && !exact.editor) return 'verified';
                observed = normalizeInputValue(exact.value);
              } catch (error) {
                if (isFatalDebuggerError(error, signal)) throw error;
                return (await navigatedAfterSubmit()) ? 'verified' : 'unverified';
              }
              if (!verifiesInput(observed, expected, replace, before)) return 'verified';
              if (await navigatedAfterSubmit()) return 'verified';
              if (Date.now() >= settleDeadline) {
                polling = false;
              } else {
                await this.#delay(
                  Math.min(INPUT_POLL_INTERVAL_MS, settleDeadline - Date.now()),
                  signal,
                );
              }
            } while (polling);
            return 'unchanged';
          },
        );
      } catch (error) {
        if (isFatalDebuggerError(error, signal)) throw error;
        return (await navigatedAfterSubmit()) ? 'verified' : 'unverified';
      }
    })();
    if (outcome !== 'unchanged') return outcome;
    throw new BrowserActionError(
      'ACTION_STATE_MISMATCH',
      'The submitted editable still contains the requested text.',
      'submit',
    );
  }

  async #click(
    session: DebuggerSession,
    point: Point,
    button: 'left' | 'right' | 'middle',
    count: 1 | 2,
  ): Promise<void> {
    await this.#dependencies.transport.send(session, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
      button: 'none',
    });
    for (let clickCount = 1; clickCount <= count; clickCount += 1) {
      let primaryFailed = false;
      try {
        await this.#dependencies.transport.send(session, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: point.x,
          y: point.y,
          button,
          clickCount,
        });
      } catch (error) {
        primaryFailed = true;
        throw error;
      } finally {
        await this.#dependencies.transport
          .send(session, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: point.x,
            y: point.y,
            button,
            clickCount,
          })
          .catch((cleanupError: unknown) => {
            if (!primaryFailed) throw cleanupError;
          });
      }
    }
  }

  async #drag(session: DebuggerSession, from: Point, to: Point): Promise<void> {
    await this.#dependencies.transport.send(session, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x,
      y: from.y,
      button: 'none',
    });
    let point = from;
    let primaryFailed = false;
    try {
      await this.#dependencies.transport.send(session, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        ...from,
        button: 'left',
        clickCount: 1,
      });
      for (const progress of [0.25, 0.5, 0.75, 1]) {
        point = {
          x: from.x + (to.x - from.x) * progress,
          y: from.y + (to.y - from.y) * progress,
        };
        await this.#dependencies.transport.send(session, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          ...point,
          button: 'left',
          buttons: 1,
        });
      }
    } catch (error) {
      primaryFailed = true;
      throw error;
    } finally {
      await this.#dependencies.transport
        .send(session, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          ...point,
          button: 'left',
          clickCount: 1,
        })
        .catch((cleanupError: unknown) => {
          if (!primaryFailed) throw cleanupError;
        });
    }
  }

  async #dispatchKey(
    session: DebuggerSession,
    chord: Extract<ParsedKeyChord, { readonly kind: 'key' }>,
  ): Promise<void> {
    const virtualKeyCode = (() => {
      if (chord.code === 'Enter') return 13;
      if (chord.code === 'Tab') return 9;
      if (chord.code === 'Escape') return 27;
      if (chord.code === 'Space') return 32;
      if (chord.code === 'Backspace') return 8;
      if (chord.code === 'Delete') return 46;
      if (chord.code.startsWith('Key') && chord.code.length === 4) {
        return chord.code.charCodeAt(3);
      }
      if (chord.code.startsWith('Digit') && chord.code.length === 6) {
        return chord.code.charCodeAt(5);
      }
      return undefined;
    })();
    const text = chord.modifiers === 0 && chord.key === 'Enter' ? '\r' : undefined;
    const key = {
      key: chord.key,
      code: chord.code,
      modifiers: chord.modifiers,
      ...(virtualKeyCode === undefined
        ? {}
        : {
            windowsVirtualKeyCode: virtualKeyCode,
            nativeVirtualKeyCode: virtualKeyCode,
          }),
    };
    let primaryFailed = false;
    try {
      await this.#dependencies.transport.send(session, 'Input.dispatchKeyEvent', {
        ...key,
        type: 'keyDown',
        ...(text === undefined ? {} : { text, unmodifiedText: text }),
      });
    } catch (error) {
      primaryFailed = true;
      throw error;
    } finally {
      await this.#dependencies.transport
        .send(session, 'Input.dispatchKeyEvent', {
          ...key,
          type: 'keyUp',
        })
        .catch((cleanupError: unknown) => {
          if (!primaryFailed) throw cleanupError;
        });
    }
  }

  async #navigateHistory(session: DebuggerSession, direction: 'back' | 'forward'): Promise<void> {
    const history =
      await this.#dependencies.transport.send<Protocol.Page.GetNavigationHistoryResponse>(
        session,
        'Page.getNavigationHistory',
      );
    const index = history.currentIndex + (direction === 'back' ? -1 : 1);
    const entry = history.entries[index];
    if (!entry)
      throw new BrowserActionError('HISTORY_UNAVAILABLE', 'Browser history is unavailable.');
    await this.#dependencies.transport.send(session, 'Page.navigateToHistoryEntry', {
      entryId: entry.id,
    });
  }

  async #viewport(session: DebuggerSession): Promise<ViewportState> {
    const metrics = await this.#dependencies.transport.send<Protocol.Page.GetLayoutMetricsResponse>(
      session,
      'Page.getLayoutMetrics',
    );
    const viewport = resolveCssViewport(metrics);
    if (!viewport) throw new Error('Frame viewport metrics are unavailable.');
    const content = resolveCssContentSize(metrics);
    const extentKnown =
      content !== undefined &&
      [content.width, content.height].every(
        (value) => typeof value === 'number' && Number.isFinite(value),
      );
    const contentWidth = extentKnown ? Math.max(viewport.clientWidth, content.width) : undefined;
    const contentHeight = extentKnown ? Math.max(viewport.clientHeight, content.height) : undefined;
    return {
      width: viewport.clientWidth,
      height: viewport.clientHeight,
      pageX: viewport.pageX,
      pageY: viewport.pageY,
      maxX:
        contentWidth === undefined
          ? viewport.pageX
          : Math.max(0, contentWidth - viewport.clientWidth),
      maxY:
        contentHeight === undefined
          ? viewport.pageY
          : Math.max(0, contentHeight - viewport.clientHeight),
      extentKnown,
    };
  }

  async #waitForViewportChange(
    session: DebuggerSession,
    before: ViewportState,
    settleAtBoundary: boolean,
    signal: AbortSignal,
  ): Promise<ViewportState> {
    let current = await this.#viewport(session);
    const deadline = Date.now() + (settleAtBoundary ? SCROLL_SETTLE_TIMEOUT_MS : 100);
    while (
      current.pageX === before.pageX &&
      current.pageY === before.pageY &&
      current.maxX === before.maxX &&
      current.maxY === before.maxY &&
      Date.now() < deadline
    ) {
      await this.#delay(Math.min(SCROLL_POLL_INTERVAL_MS, deadline - Date.now()), signal);
      current = await this.#viewport(session);
    }
    return current;
  }

  #atRequestedViewportBoundary(state: ViewportState, deltaX: number, deltaY: number): boolean {
    if (!state.extentKnown || (deltaX === 0 && deltaY === 0)) return false;
    const atX =
      deltaX === 0 ||
      (deltaX < 0 && state.pageX <= SCROLL_BOUNDARY_EPSILON_CSS_PX) ||
      (deltaX > 0 && state.pageX >= state.maxX - SCROLL_BOUNDARY_EPSILON_CSS_PX);
    const atY =
      deltaY === 0 ||
      (deltaY < 0 && state.pageY <= SCROLL_BOUNDARY_EPSILON_CSS_PX) ||
      (deltaY > 0 && state.pageY >= state.maxY - SCROLL_BOUNDARY_EPSILON_CSS_PX);
    return atX && atY;
  }

  async #validatePoint(session: DebuggerSession, point: Point): Promise<void> {
    const viewport = await this.#viewport(session);
    if (point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) {
      throw new BrowserActionError(
        'POINT_OUT_OF_VIEWPORT',
        'The screenshot point is outside the current viewport.',
      );
    }
  }

  async #pointerPoint(
    snapshot: BrowserSessionSnapshot,
    session: DebuggerSession,
    point: Point,
  ): Promise<Point> {
    if (session.sessionId === undefined) return point;
    let offsetX = 0;
    let offsetY = 0;
    const childBySessionId = new Map<string, ChildTargetSession>();
    for (const child of snapshot.children.values()) {
      childBySessionId.set(child.session.sessionId, child);
    }
    let currentSessionId: string | null = session.sessionId;
    const visited = new Set<string>();
    while (currentSessionId !== null && !visited.has(currentSessionId)) {
      visited.add(currentSessionId);
      const child = childBySessionId.get(currentSessionId);
      if (!child) break;
      const parentSession: DebuggerSession =
        child.parentSessionId === null
          ? snapshot.root
          : (childBySessionId.get(child.parentSessionId)?.session ?? snapshot.root);
      try {
        const owner = await this.#dependencies.transport.send<Protocol.DOM.GetFrameOwnerResponse>(
          parentSession,
          'DOM.getFrameOwner',
          { frameId: child.targetId },
        );
        if (owner.backendNodeId !== undefined) {
          const box = await this.#dependencies.transport.send<Protocol.DOM.GetBoxModelResponse>(
            parentSession,
            'DOM.getBoxModel',
            { backendNodeId: owner.backendNodeId },
          );
          const contentRect = quadRect(box.model.content) ?? quadRect(box.model.border);
          if (contentRect) {
            offsetX += contentRect.x;
            offsetY += contentRect.y;
          }
        }
      } catch (error) {
        if (isFatalDebuggerError(error)) throw error;
        break;
      }
      currentSessionId = child.parentSessionId;
    }
    return { x: point.x + offsetX, y: point.y + offsetY };
  }

  async #wait(
    snapshot: BrowserSessionSnapshot,
    condition: 'load' | 'network_idle' | 'dom_stable' | 'delay',
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    if (condition === 'delay') {
      await this.#delay(timeoutMs, signal);
      return;
    }
    if (condition === 'load') {
      const ready = await this.#dependencies.transport.send<Protocol.Runtime.EvaluateResponse>(
        snapshot.root,
        'Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true },
      );
      if (ready.result.value === 'complete') return;
      await this.#waitForEvents(snapshot.root, timeoutMs, signal, ['Page.loadEventFired'], 0);
      return;
    }
    const network = condition === 'network_idle';
    if (network) {
      await this.#waitForNetworkIdle(
        [snapshot.root, ...[...snapshot.children.values()].map(({ session }) => session)],
        timeoutMs,
        signal,
      );
      return;
    }
    await this.#waitForDomStable(snapshot.root, timeoutMs, DOM_STABLE_QUIET_MS, signal);
  }

  async #waitForDomStable(
    session: DebuggerSession,
    timeoutMs: number,
    quietMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const effectiveQuietMs = Math.min(quietMs, timeoutMs);
    try {
      const response = await this.#dependencies.transport.send<Protocol.Runtime.EvaluateResponse>(
        session,
        'Runtime.evaluate',
        {
          expression: waitForDomStableExpression(effectiveQuietMs, timeoutMs),
          awaitPromise: true,
          returnByValue: true,
        },
      );
      const result = response.result?.value as { readonly settled?: unknown } | undefined;
      if (response.exceptionDetails === undefined && typeof result?.settled === 'boolean') {
        if (result.settled) return;
        throw new BrowserActionError('WAIT_TIMEOUT', 'The browser wait timed out.');
      }
    } catch (error) {
      if (error instanceof BrowserActionError || isFatalDebuggerError(error, signal)) {
        throw error;
      }
      // Fall back to CDP DOM event quiet waiting if page evaluation is unavailable.
    }
    await this.#waitForEvents(
      session,
      timeoutMs,
      signal,
      [
        'DOM.documentUpdated',
        'DOM.attributeModified',
        'DOM.childNodeInserted',
        'DOM.childNodeRemoved',
      ],
      effectiveQuietMs,
    );
  }

  #waitForNetworkIdle(
    sessions: readonly DebuggerSession[],
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Browser wait was aborted.', 'AbortError'));
    }
    const rootTabId = sessions[0]?.tabId;
    const sessionKey = ({ tabId, sessionId }: DebuggerSession): string =>
      `${String(tabId)}:${sessionId ?? 'root'}`;
    const sessionKeys = new Set(sessions.map(sessionKey));
    const inFlight = new Set<string>();
    return new Promise((resolve, reject) => {
      let done = false;
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown): void => {
        if (done) return;
        done = true;
        clearTimeout(timeoutTimer);
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        unsubscribe();
        unsubscribeDetach();
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const timeoutTimer = setTimeout(
        () => finish(new BrowserActionError('WAIT_TIMEOUT', 'The browser wait timed out.')),
        timeoutMs,
      );
      const scheduleQuiet = (): void => {
        if (inFlight.size > 0 || done) return;
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish(), 500);
      };
      const unsubscribe = this.#dependencies.transport.onEvent((source, method, params) => {
        const sourceKey = sessionKey(source);
        if (!sessionKeys.has(sourceKey)) return;
        const requestId = params.requestId;
        if (typeof requestId !== 'string' || requestId.length === 0) return;
        const requestKey = `${sourceKey}:${requestId}`;
        if (method === 'Network.requestWillBeSent') {
          inFlight.add(requestKey);
          if (quietTimer !== undefined) clearTimeout(quietTimer);
          quietTimer = undefined;
          return;
        }
        if (method !== 'Network.loadingFinished' && method !== 'Network.loadingFailed') return;
        inFlight.delete(requestKey);
        scheduleQuiet();
      });
      const unsubscribeDetach = this.#dependencies.transport.onDetach((source) => {
        if (
          rootTabId !== undefined &&
          source.tabId === rootTabId &&
          source.sessionId === undefined
        ) {
          finish(
            new DebuggerTransportError(
              'COMMAND_FAILED',
              'The debugger detached while waiting for network idle.',
            ),
          );
          return;
        }
        const sourceKey = sessionKey(source);
        if (!sessionKeys.has(sourceKey)) return;
        sessionKeys.delete(sourceKey);
        const prefix = `${sourceKey}:`;
        for (const key of inFlight) {
          if (key.startsWith(prefix)) inFlight.delete(key);
        }
        scheduleQuiet();
      });
      const onAbort = (): void =>
        finish(new DOMException('Browser wait was aborted.', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (rootTabId !== undefined && this.#dependencies.network?.isActive?.(rootTabId)) {
        scheduleQuiet();
        return;
      }
      Promise.all(
        sessions.map((session) => {
          const enable = this.#dependencies.transport.send(session, 'Network.enable');
          return session.sessionId === undefined
            ? enable
            : enable.catch((error: unknown) => {
                if (isFatalDebuggerError(error, signal)) throw error;
                sessionKeys.delete(sessionKey(session));
              });
        }),
      ).then(scheduleQuiet, finish);
    });
  }

  #waitForEvents(
    session: DebuggerSession,
    timeoutMs: number,
    signal: AbortSignal,
    methods: readonly string[],
    quietMs: number,
  ): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Browser wait was aborted.', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      let done = false;
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timeoutTimer);
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        unsubscribe();
        unsubscribeDetach();
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const scheduleQuiet = () => {
        if (done) return;
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish(), quietMs);
      };
      if (quietMs > 0) scheduleQuiet();
      const timeoutTimer = setTimeout(
        () => finish(new BrowserActionError('WAIT_TIMEOUT', 'The browser wait timed out.')),
        timeoutMs,
      );
      const unsubscribe = this.#dependencies.transport.onEvent((source, method) => {
        if (
          source.tabId === session.tabId &&
          source.sessionId === session.sessionId &&
          methods.includes(method)
        ) {
          if (quietMs === 0) finish();
          else scheduleQuiet();
        }
      });
      const unsubscribeDetach = this.#dependencies.transport.onDetach((source) => {
        if (
          source.tabId === session.tabId &&
          (source.sessionId === undefined || source.sessionId === session.sessionId)
        ) {
          finish(
            new DebuggerTransportError(
              'COMMAND_FAILED',
              'The debugger detached while waiting for browser events.',
            ),
          );
        }
      });
      const onAbort = () => finish(new DOMException('Browser wait was aborted.', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #delay(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Browser delay was aborted.', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Browser delay was aborted.', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async #currentUrl(session: DebuggerSession): Promise<string | null> {
    try {
      const history =
        await this.#dependencies.transport.send<Protocol.Page.GetNavigationHistoryResponse>(
          session,
          'Page.getNavigationHistory',
        );
      return history.entries[history.currentIndex]?.url.slice(0, 4_096) ?? null;
    } catch (error) {
      if (isFatalDebuggerError(error)) throw error;
      return null;
    }
  }
}
