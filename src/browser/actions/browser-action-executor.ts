import type { Protocol } from 'devtools-protocol';
import type { ParsedBrowserToolCall } from '../../tools/browser/contract';
import { IMAGE_POLICY } from '../../attachments/attachment-policy';
import type { AttachmentRepository } from '../../persistence/attachment-repository';
import type { PageCommand } from '../../shared/protocol/message-types';
import { bytesToBase64 } from '../../shared/base64';
import { isAbortFailure } from '../../shared/net/http-failure';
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
import { parseKeyChord, type ParsedKeyChord } from './key-chords';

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
const MAX_EDITOR_VALUE_CHARS = 20_000;
const EDITOR_VALUE_EDGE_CHARS = 10_000;

const SELECT_FUNCTION = `function(value) {
  if (!(this instanceof HTMLSelectElement)) return { ok: false };
  this.value = value;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, value: this.value };
}`;

// Inlined into both page-side functions so target selection and progress measurements agree.
const SCROLL_TARGET_SETUP = `
  const element = this;
  const window_ = element?.ownerDocument?.defaultView;
  if (!window_?.Element || !(element instanceof window_.Element)) return { found: false };
  const scrollable = (candidate) => {
    const style = window_.getComputedStyle(candidate);
    const overflow = (value) => value === 'auto' || value === 'scroll' || value === 'overlay' || value === 'hidden';
    return (
      (overflow(style.overflowX) && candidate.scrollWidth > candidate.clientWidth + 1) ||
      (overflow(style.overflowY) && candidate.scrollHeight > candidate.clientHeight + 1)
    );
  };
  const state = (candidate) => {
    const text = candidate.textContent || '';
    const sample = text.length <= 4096 ? text : text.slice(0, 2048) + text.slice(-2048);
    let hash = 0x811c9dc5;
    for (let index = 0; index < sample.length; index += 1) {
      hash ^= sample.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return {
      x: candidate.scrollLeft,
      y: candidate.scrollTop,
      maxX: Math.max(0, candidate.scrollWidth - candidate.clientWidth),
      maxY: Math.max(0, candidate.scrollHeight - candidate.clientHeight),
      clientWidth: candidate.clientWidth,
      clientHeight: candidate.clientHeight,
      contentKey: [candidate.childElementCount, candidate.scrollWidth, candidate.scrollHeight, hash >>> 0].join(':'),
    };
  };
  let target = element;
  while (target && !scrollable(target)) target = target.parentElement;
  if (!target) return { found: false };`;

const SCROLL_ELEMENT_FUNCTION = `function(deltaX, deltaY) {
  const __chatbrowserxScrollTarget = true;
  void __chatbrowserxScrollTarget;
  ${SCROLL_TARGET_SETUP}
  const before = state(target);
  if (typeof target.scrollBy === 'function') {
    try {
      target.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    } catch {
      target.scrollLeft = before.x + deltaX;
      target.scrollTop = before.y + deltaY;
    }
  } else {
    target.scrollLeft = before.x + deltaX;
    target.scrollTop = before.y + deltaY;
  }
  const after = state(target);
  return {
    found: true,
    beforeX: before.x,
    beforeY: before.y,
    beforeMaxX: before.maxX,
    beforeMaxY: before.maxY,
    afterX: after.x,
    afterY: after.y,
    maxX: after.maxX,
    maxY: after.maxY,
    beforeContentKey: before.contentKey,
    afterContentKey: after.contentKey,
  };
}`;

const READ_SCROLL_STATE_FUNCTION = `function() {
  const __chatbrowserxScrollState = true;
  void __chatbrowserxScrollState;
  ${SCROLL_TARGET_SETUP}
  return { found: true, ...state(target) };
}`;

const CLICK_ELEMENT_FUNCTION = `function() {
  if (!this || typeof this.click !== 'function') return { dispatched: false };
  this.click();
  return { dispatched: true };
}`;

const READ_SELECTION_STATE_FUNCTION = `function(role) {
  const __chatbrowserxSelectionState = true;
  void __chatbrowserxSelectionState;
  const element = this;
  const window_ = element?.ownerDocument?.defaultView;
  if (!window_?.Element || !(element instanceof window_.Element)) {
    return { observable: false };
  }
  if (!element.isConnected) return { observable: false };
  const booleanAttribute = (name) => {
    const value = element.getAttribute(name);
    if (value === null) return undefined;
    const normalized = value.trim().toLowerCase();
    if (normalized === '' || normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    return undefined;
  };
  let selected;
  if (role === 'option') {
    if (typeof element.selected === 'boolean') selected = element.selected;
    if (selected === undefined) selected = booleanAttribute('aria-selected');
    if (selected === undefined) selected = booleanAttribute('data-selected');
  } else {
    if (typeof element.checked === 'boolean') selected = element.checked;
    if (selected === undefined) selected = booleanAttribute('aria-checked');
    if (selected === undefined) selected = booleanAttribute('data-checked');
  }
  const dataState = (element.getAttribute('data-state') || '').trim().toLowerCase();
  if (selected === undefined && ['checked', 'selected', 'on'].includes(dataState)) selected = true;
  if (selected === undefined && ['unchecked', 'unselected', 'off'].includes(dataState)) selected = false;
  const className = typeof element.className === 'string' ? element.className : '';
  const tokens = className.split(/\\s+/).filter(Boolean);
  if (
    selected === undefined &&
    tokens.some((token) => /(?:^|[-_])(?:is[-_]|state[-_])?(?:checked|selected)(?:$|[-_])/i.test(token))
  ) {
    selected = true;
  }
  if (
    selected === undefined &&
    tokens.some((token) => /(?:^|[-_])(?:checkbox|radio|switch|choice|option)(?:$|[-_])/i.test(token))
  ) {
    selected = false;
  }
  return selected === undefined
    ? { observable: false }
    : { observable: true, selected };
}`;

const FIND_ACTIONABLE_POINT_FUNCTION = `function(points) {
  const __chatbrowserxActionablePoint = true;
  void __chatbrowserxActionablePoint;
  const element = this;
  const document_ = element?.ownerDocument;
  const window_ = document_?.defaultView;
  if (
    !window_?.Element ||
    !(element instanceof window_.Element) ||
    !element.isConnected ||
    typeof document_.elementFromPoint !== 'function' ||
    !Array.isArray(points)
  ) {
    return null;
  }
  const isIndependentControl = (candidate) => candidate.matches(
    'button,a[href],input,select,textarea,summary,[contenteditable="true"],[onclick],[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"]'
  ) || candidate.tabIndex >= 0;
  const composedRelated = (target, hit) => {
    if (window_.HTMLLabelElement && hit instanceof window_.HTMLLabelElement && hit.control === target) return true;
    const labelControl = window_.HTMLLabelElement && target instanceof window_.HTMLLabelElement ? target.control : null;
    let current = hit;
    for (let depth = 0; current && depth < 32; depth += 1) {
      if (current === target) return true;
      if (current !== labelControl && isIndependentControl(current)) return false;
      const root = current.getRootNode?.();
      current = current.parentElement ||
        (window_.ShadowRoot && root instanceof window_.ShadowRoot ? root.host : null);
    }
    return false;
  };
  let frameOffsetX = 0;
  let frameOffsetY = 0;
  let currentWindow = window_;
  for (let depth = 0; currentWindow && depth < 16; depth += 1) {
    let frameElement = null;
    try {
      frameElement = currentWindow.frameElement;
    } catch {
      break;
    }
    if (!frameElement) break;
    const parentWindow = frameElement.ownerDocument?.defaultView;
    if (!parentWindow || parentWindow === currentWindow) break;
    const frameRect = frameElement.getBoundingClientRect();
    const frameStyle = parentWindow.getComputedStyle?.(frameElement);
    frameOffsetX +=
      frameRect.left +
      (Number.parseFloat(frameStyle?.borderLeftWidth || '0') || 0) +
      (Number.parseFloat(frameStyle?.paddingLeft || '0') || 0);
    frameOffsetY +=
      frameRect.top +
      (Number.parseFloat(frameStyle?.borderTopWidth || '0') || 0) +
      (Number.parseFloat(frameStyle?.paddingTop || '0') || 0);
    currentWindow = parentWindow;
  }
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const localX = point.x - frameOffsetX;
    const localY = point.y - frameOffsetY;
    let hit = document_.elementFromPoint(localX, localY);
    for (let depth = 0; hit?.shadowRoot && depth < 8; depth += 1) {
      const inner = hit.shadowRoot.elementFromPoint?.(localX, localY);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (hit && composedRelated(element, hit)) return index;
  }
  return -1;
}`;

const FOCUSED_EDITABLE_VALUE_EXPRESSION = `(() => {
  let element = document.activeElement;
  for (let depth = 0; element && depth < 16; depth += 1) {
    if (element.shadowRoot?.activeElement) {
      element = element.shadowRoot.activeElement;
      continue;
    }
    if (element.tagName === 'IFRAME') {
      let inner = null;
      try {
        inner = element.contentDocument?.activeElement ?? null;
      } catch {
        break;
      }
      if (inner && inner !== element) {
        element = inner;
        continue;
      }
    }
    break;
  }
  if (!element) return null;
  if ('value' in element && typeof element.value === 'string') return element.value;
  const window_ = element.ownerDocument?.defaultView;
  if (window_?.HTMLElement && element instanceof window_.HTMLElement && element.isContentEditable) {
    return element.innerText ?? element.textContent ?? '';
  }
  return null;
})()`;

const INSERT_FOCUSED_TEXT_FUNCTION = `function(text, replace, customEditor) {
  const __chatbrowserxInsertText = true;
  void __chatbrowserxInsertText;
  const isElement = (candidate) => candidate?.ownerDocument?.defaultView?.Element &&
    candidate instanceof candidate.ownerDocument.defaultView.Element;
  const composedParent = (candidate) => {
    const root = candidate?.getRootNode?.();
    return candidate?.parentElement || (root?.host && isElement(root.host) ? root.host : null);
  };
  const isEditable = (candidate) => {
    const window_ = candidate?.ownerDocument?.defaultView;
    return Boolean(
      candidate &&
      ((typeof window_?.HTMLInputElement === 'function' &&
        candidate instanceof window_.HTMLInputElement) ||
        (typeof window_?.HTMLTextAreaElement === 'function' &&
          candidate instanceof window_.HTMLTextAreaElement) ||
        (typeof window_?.HTMLElement === 'function' &&
          candidate instanceof window_.HTMLElement &&
          candidate.isContentEditable))
    );
  };
  let source = isElement(this) ? this : this.document?.activeElement;
  let active = source?.ownerDocument?.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  let element = source;
  while (element && !isEditable(element)) element = composedParent(element);
  if (
    !element &&
    isEditable(active) &&
    (!isElement(source) || source.contains(active) || active.contains(source))
  ) {
    element = active;
  }
  const window_ = element?.ownerDocument?.defaultView;
  if (
    element &&
    ((typeof window_?.HTMLInputElement === 'function' &&
      element instanceof window_.HTMLInputElement) ||
      (typeof window_?.HTMLTextAreaElement === 'function' &&
        element instanceof window_.HTMLTextAreaElement)) &&
    typeof window_.InputEvent === 'function'
  ) {
    const before = element.value;
    const start = replace ? 0 : (element.selectionStart ?? before.length);
    const end = replace ? before.length : (element.selectionEnd ?? start);
    const value = before.slice(0, start) + text + before.slice(end);
    const prototype = element instanceof window_.HTMLTextAreaElement
      ? window_.HTMLTextAreaElement.prototype
      : window_.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    try {
      element.setSelectionRange?.(start + text.length, start + text.length);
    } catch {
      // Input types such as email/number do not support selection ranges.
    }
    const event = new window_.InputEvent('input', {
      bubbles: true,
      composed: true,
      inputType: customEditor
        ? 'insertFromPaste'
        : replace
          ? 'insertReplacementText'
          : 'insertText',
      data: text,
    });
    element.dispatchEvent(event);
    return {
      dispatched: true,
      strategy: customEditor ? 'input_from_paste' : 'native_input',
      defaultPrevented: event.defaultPrevented,
    };
  }
  if (!element || !window_?.DataTransfer || !window_.ClipboardEvent) {
    return { dispatched: false };
  }
  const clipboardData = new window_.DataTransfer();
  clipboardData.setData('text/plain', text);
  const event = new window_.ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    composed: true,
    clipboardData,
  });
  element.dispatchEvent(event);
  const content = () => element.innerText ?? element.textContent ?? '';
  if (event.defaultPrevented || content().includes(text)) {
    return {
      dispatched: true,
      strategy: 'synthetic_paste',
      defaultPrevented: event.defaultPrevented,
    };
  }
  if (!(element instanceof window_.HTMLElement) || !element.isContentEditable) {
    return { dispatched: true, strategy: 'synthetic_paste', defaultPrevented: false };
  }
  const document_ = element.ownerDocument;
  const selection = window_.getSelection();
  let range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const container = range?.commonAncestorContainer;
  const rangeInside = container && (container === element || element.contains(container));
  if (!range || replace || !rangeInside) {
    range = document_.createRange();
    range.selectNodeContents(element);
    if (!replace) range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  const inserted = document_.execCommand?.('insertText', false, text) === true;
  if (!inserted) {
    range.deleteContents();
    const textNode = document_.createTextNode(text);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    element.dispatchEvent(new window_.InputEvent('input', {
      bubbles: true,
      composed: true,
      inputType: replace ? 'insertReplacementText' : 'insertText',
      data: text,
    }));
  }
  return { dispatched: true, strategy: inserted ? 'insert_text' : 'range_insert' };
}`;

/** Finds a visible image-insert control only when the same local editor owns a compatible input. */
export function findImageFileInputTrigger(
  this: unknown,
  mimeType: string,
): { readonly found: boolean; readonly x?: number; readonly y?: number } {
  const __chatbrowserxImageFileInputTrigger = true;
  void __chatbrowserxImageFileInputTrigger;
  const source = this as (Node & { readonly document?: Document }) | null;
  const document_ = source?.ownerDocument ?? source?.document;
  const window_ = document_?.defaultView;
  if (!document_ || !window_?.Element) return { found: false };
  const isElement = (candidate: unknown): candidate is Element =>
    Boolean(window_.Element && candidate instanceof window_.Element);
  const composedParent = (candidate: Node): Element | null => {
    const root = candidate?.getRootNode?.();
    return (
      candidate?.parentElement ||
      (window_.ShadowRoot && root instanceof window_.ShadowRoot ? root.host : null)
    );
  };
  const target = isElement(source)
    ? source
    : source instanceof window_.Node
      ? composedParent(source)
      : null;
  if (!target?.isConnected) return { found: false };
  let observationRoot = target;
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = composedParent(observationRoot);
    if (!parent) break;
    observationRoot = parent;
  }
  const accepted = (candidate: HTMLInputElement): boolean => {
    const normalizedMime = mimeType.trim().toLowerCase();
    const extension =
      normalizedMime === 'image/jpeg' ? '.jpg' : `.${normalizedMime.split('/')[1] || ''}`;
    return candidate.accept
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .some(
        (value) =>
          value === normalizedMime ||
          value === 'image/*' ||
          value === extension ||
          (normalizedMime === 'image/jpeg' && value === '.jpeg'),
      );
  };
  const inputs = Array.from(observationRoot.querySelectorAll('input[type="file"]')).filter(
    (candidate): candidate is HTMLInputElement =>
      Boolean(
        window_.HTMLInputElement &&
        candidate instanceof window_.HTMLInputElement &&
        !candidate.disabled &&
        accepted(candidate),
      ),
  );
  if (inputs.length === 0) return { found: false };
  const path = (element: Element): Element[] => {
    const result: Element[] = [];
    let current: Element | null = element;
    while (current && result.length < 32) {
      result.push(current);
      current = composedParent(current);
    }
    return result;
  };
  const distance = (left: Element, right: Element): number => {
    const leftPath = path(left);
    const rightPath = path(right);
    const common = leftPath.find((candidate) => rightPath.includes(candidate));
    return common ? leftPath.indexOf(common) + rightPath.indexOf(common) : Number.MAX_SAFE_INTEGER;
  };
  const hintPattern = /(?:^|[-_\s:])(?:insert[-_\s:]*)?(?:image|photo|picture)(?:$|[-_\s:])/i;
  const candidates = Array.from(observationRoot.querySelectorAll('*')).flatMap((candidate) => {
    if (
      candidate === target ||
      target.contains(candidate) ||
      (window_.HTMLInputElement && candidate instanceof window_.HTMLInputElement) ||
      candidate.matches('img, canvas, video, object, embed')
    ) {
      return [];
    }
    const rect = candidate.getBoundingClientRect();
    const style = window_.getComputedStyle(candidate);
    if (
      rect.width < 4 ||
      rect.height < 4 ||
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.pointerEvents === 'none'
    ) {
      return [];
    }
    const attributes = candidate
      .getAttributeNames()
      .flatMap((name) => [name, candidate.getAttribute(name) || '']);
    const controlSemantics = [candidate.tagName, ...attributes].join(' ');
    const actionable =
      candidate.matches('button, a[href], [role="button"], [role="menuitem"], [tabindex]') ||
      style.cursor === 'pointer' ||
      /(?:^|[-_\s:])(?:button|control|action|command|tool)(?:$|[-_\s:])/i.test(controlSemantics);
    if (!actionable) return [];
    const ownText =
      candidate.children.length === 0 && (candidate.textContent || '').length <= 80
        ? candidate.textContent || ''
        : '';
    const textHint = /^(?:insert\s+)?(?:image|photo|picture)$/i.test(ownText.trim());
    if (!textHint && !hintPattern.test(controlSemantics)) return [];
    const inputDistance = Math.min(...inputs.map((input) => distance(candidate, input)));
    const targetDistance = distance(candidate, target);
    if (!Number.isSafeInteger(inputDistance) || !Number.isSafeInteger(targetDistance)) return [];
    return [
      {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        score: inputDistance + targetDistance,
      },
    ];
  });
  let frameOffsetX = 0;
  let frameOffsetY = 0;
  let currentWindow: Window | null = window_;
  for (let depth = 0; currentWindow && depth < 16; depth += 1) {
    let frameElement: Element | null;
    try {
      frameElement = currentWindow.frameElement;
    } catch {
      break;
    }
    if (!frameElement) break;
    const parentWindow: Window | null = frameElement.ownerDocument?.defaultView ?? null;
    if (!parentWindow || parentWindow === currentWindow) break;
    const frameRect = frameElement.getBoundingClientRect();
    const frameStyle = parentWindow.getComputedStyle?.(frameElement);
    frameOffsetX +=
      frameRect.left +
      (Number.parseFloat(frameStyle?.borderLeftWidth || '0') || 0) +
      (Number.parseFloat(frameStyle?.paddingLeft || '0') || 0);
    frameOffsetY +=
      frameRect.top +
      (Number.parseFloat(frameStyle?.borderTopWidth || '0') || 0) +
      (Number.parseFloat(frameStyle?.paddingTop || '0') || 0);
    currentWindow = parentWindow;
  }
  candidates.sort((left, right) => left.score - right.score);
  const best = candidates[0];
  return best
    ? { found: true, x: best.x + frameOffsetX, y: best.y + frameOffsetY }
    : { found: false };
}

const FIND_IMAGE_FILE_INPUT_TRIGGER_FUNCTION = findImageFileInputTrigger.toString();

export async function pasteImageIntoEditor(
  this: unknown,
  base64: string,
  mimeType: string,
  fileName: string,
  settleMs = 3_000,
): Promise<Readonly<Record<string, unknown>>> {
  const __chatbrowserxPasteImage = true;
  void __chatbrowserxPasteImage;
  const source = this as (Node & { readonly document?: Document }) | null;
  const document_ = source?.ownerDocument ?? source?.document;
  const window_ = document_?.defaultView;
  if (!document_ || !window_?.DataTransfer || !window_.File || typeof window_.atob !== 'function') {
    return { dispatched: false, reason: 'clipboard_api_unavailable' };
  }
  const isElement = (candidate: unknown): candidate is Element =>
    Boolean(window_.Element && candidate instanceof window_.Element);
  const composedParent = (candidate: Node): Element | null => {
    const root = candidate?.getRootNode?.();
    return (
      candidate?.parentElement ||
      (window_.ShadowRoot && root instanceof window_.ShadowRoot ? root.host : null)
    );
  };
  const acceptsPaste = (candidate: unknown): candidate is Element => {
    if (!isElement(candidate)) return false;
    if (window_.HTMLInputElement && candidate instanceof window_.HTMLInputElement) return true;
    if (window_.HTMLTextAreaElement && candidate instanceof window_.HTMLTextAreaElement)
      return true;
    return Boolean(
      window_.HTMLElement &&
      candidate instanceof window_.HTMLElement &&
      (candidate.isContentEditable ||
        ['', 'true', 'plaintext-only'].includes(
          (candidate.getAttribute('contenteditable') ?? 'false').trim().toLowerCase(),
        ) ||
        candidate.getAttribute('role') === 'textbox'),
    );
  };
  let element: Element | null = isElement(source)
    ? source
    : source instanceof window_.Node
      ? composedParent(source)
      : null;
  let target: Element | null = null;
  for (let depth = 0; element && depth < 10; depth += 1) {
    if (acceptsPaste(element)) {
      target = element;
      break;
    }
    element = composedParent(element);
  }
  if (!target && isElement(source) && typeof source.querySelector === 'function') {
    target = source.querySelector(
      'input[type="file"], [contenteditable="true"], [contenteditable="plaintext-only"], textarea, [role="textbox"]',
    );
  }
  if (!target || !target.isConnected) return { dispatched: false, reason: 'target_not_editable' };
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const binary = window_.atob(base64);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  } catch {
    return { dispatched: false, reason: 'invalid_image_data' };
  }
  const file = new window_.File([bytes], fileName, {
    type: mimeType,
    lastModified: Date.now(),
  });
  const clipboardData = new window_.DataTransfer();
  clipboardData.items.add(file);
  let observationRoot = target;
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = composedParent(observationRoot);
    if (!parent) break;
    observationRoot = parent;
  }
  const directFileInput =
    window_.HTMLInputElement &&
    target instanceof window_.HTMLInputElement &&
    target.type.toLowerCase() === 'file'
      ? target
      : null;
  const fileInput = directFileInput;
  const mediaSelector = 'img, canvas, video, object, embed, [role="img"]';
  const previewHintPattern =
    /(?:^|[-_\s:])(?:attachment|upload|image|photo|picture|preview|file)(?:$|[-_\s:])/i;
  const isVisualElement = (candidate: Element): boolean => {
    if (candidate.matches(mediaSelector)) return true;
    const backgroundImage = window_.getComputedStyle(candidate).backgroundImage;
    return backgroundImage !== 'none' && /url\s*\(/i.test(backgroundImage);
  };
  const hasPreviewHint = (candidate: Element): boolean => {
    const attributes = candidate
      .getAttributeNames()
      .flatMap((name) => [name, candidate.getAttribute(name) || '']);
    return previewHintPattern.test([candidate.tagName, ...attributes].join(' '));
  };
  const previewSignature = (candidate: Element): string => {
    const source =
      'currentSrc' in candidate && typeof candidate.currentSrc === 'string'
        ? candidate.currentSrc
        : candidate.getAttribute('src') || '';
    return [
      source,
      candidate.getAttribute('class') || '',
      candidate.getAttribute('aria-label') || '',
      candidate.getAttribute('data-state') || '',
      candidate.getAttribute('data-type') || '',
      candidate.getAttribute('style') || '',
      window_.getComputedStyle(candidate).backgroundImage,
    ].join('\u001f');
  };
  const beforeLocalElements = new Set(observationRoot.querySelectorAll('*'));
  const beforeMedia = new Set(document_.querySelectorAll(mediaSelector));
  const beforePreviewStates = new Map(
    Array.from(observationRoot.querySelectorAll('*'))
      .filter((candidate) => isVisualElement(candidate) || hasPreviewHint(candidate))
      .map((candidate) => [candidate, previewSignature(candidate)]),
  );
  const beforeTargetMarkup = target instanceof window_.HTMLElement ? target.innerHTML : null;
  const beforeTargetText = target.textContent || '';
  const targetRect = target.getBoundingClientRect();
  const countElements = () => observationRoot.querySelectorAll('*').length;
  const beforeElements = countElements();
  let mutations = 0;
  let addedElements = 0;
  const observer = window_.MutationObserver
    ? new window_.MutationObserver((records) => {
        mutations += records.length;
        for (const record of records) {
          for (const node of record.addedNodes || []) {
            if (node.nodeType === 1) addedElements += 1;
          }
        }
      })
    : null;
  observer?.observe(observationRoot, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'class', 'style', 'aria-label', 'data-state', 'data-type'],
  });
  let strategy: 'file_input' | 'clipboard_event';
  let handled: boolean;
  if (fileInput) {
    try {
      fileInput.files = clipboardData.files;
    } catch {
      observer?.disconnect();
      return { dispatched: false, reason: 'file_input_rejected' };
    }
    fileInput.dispatchEvent(new window_.Event('input', { bubbles: true, composed: true }));
    fileInput.dispatchEvent(new window_.Event('change', { bubbles: true, composed: true }));
    strategy = 'file_input';
    handled = true;
  } else {
    if (target instanceof window_.HTMLElement) target.focus({ preventScroll: true });
    let event: Event;
    try {
      event = new window_.ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData,
      });
    } catch {
      event = new window_.Event('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      Object.defineProperty(event, 'clipboardData', { value: clipboardData });
    }
    const propagated = target.dispatchEvent(event);
    strategy = 'clipboard_event';
    handled = event.defaultPrevented || propagated === false;
  }
  const boundedSettleMs = Number.isFinite(settleMs)
    ? Math.max(0, Math.min(5_000, settleMs))
    : 1_200;
  await new Promise((resolve) => window_.setTimeout(resolve, boundedSettleMs));
  observer?.disconnect();
  const isNearTarget = (candidate: Element): boolean => {
    const rect = candidate.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const horizontalOverlap = rect.right >= targetRect.left && rect.left <= targetRect.right;
    const verticalDistance = Math.max(
      0,
      targetRect.top - rect.bottom,
      rect.top - targetRect.bottom,
    );
    return horizontalOverlap && verticalDistance <= 480;
  };
  const currentLocalElements = Array.from(observationRoot.querySelectorAll('*'));
  const localPreviews = currentLocalElements.filter((candidate) => {
    const candidatePreview = isVisualElement(candidate) || hasPreviewHint(candidate);
    if (!candidatePreview) return false;
    if (!beforeLocalElements.has(candidate)) return true;
    const before = beforePreviewStates.get(candidate);
    return before !== undefined && before !== previewSignature(candidate);
  });
  const nearbyMediaPreviews = Array.from(document_.querySelectorAll(mediaSelector)).filter(
    (candidate) => !beforeMedia.has(candidate) && isNearTarget(candidate),
  );
  const previews = new Set([...localPreviews, ...nearbyMediaPreviews]);
  const targetStructureChanged =
    handled &&
    beforeTargetMarkup !== null &&
    target instanceof window_.HTMLElement &&
    target.innerHTML !== beforeTargetMarkup &&
    (target.textContent || '') === beforeTargetText;
  const localPendingImage = targetStructureChanged;
  const previewCount = previews.size + (previews.size === 0 && localPendingImage ? 1 : 0);
  const verified = previewCount > 0;
  return {
    dispatched: true,
    strategy,
    fileCount: clipboardData.files.length,
    handled,
    verified,
    mutations,
    addedElements,
    localChanged: countElements() !== beforeElements,
    targetStructureChanged,
    previewCount,
  };
}

const PASTE_IMAGE_FUNCTION = pasteImageIntoEditor.toString();

interface ImagePasteState {
  readonly connected: boolean;
  readonly pendingUpload: boolean;
  readonly elementCount: number;
  readonly mediaCount: number;
  readonly previewCount: number;
  readonly targetMarkupHash: string;
  readonly targetTextHash: string;
  readonly previewHash: string;
}

/** Returns bounded structural evidence without exposing editor content or image payloads. */
export function readImagePasteState(this: unknown): ImagePasteState {
  const __chatbrowserxImagePasteState = true;
  void __chatbrowserxImagePasteState;
  const source = this as (Node & { readonly document?: Document }) | null;
  const document_ = source?.ownerDocument ?? source?.document;
  const window_ = document_?.defaultView;
  if (!document_ || !window_?.Element) {
    return {
      connected: false,
      pendingUpload: false,
      elementCount: 0,
      mediaCount: 0,
      previewCount: 0,
      targetMarkupHash: '',
      targetTextHash: '',
      previewHash: '',
    };
  }
  let target: Element | null = window_.Element && source instanceof window_.Element ? source : null;
  if (!target && source instanceof window_.Node) {
    const root = source.getRootNode?.();
    target =
      source.parentElement ||
      (window_.ShadowRoot && root instanceof window_.ShadowRoot ? root.host : null);
  }
  for (let depth = 0; target && depth < 10; depth += 1) {
    const acceptsPaste = Boolean(
      (window_.HTMLInputElement && target instanceof window_.HTMLInputElement) ||
      (window_.HTMLTextAreaElement && target instanceof window_.HTMLTextAreaElement) ||
      (window_.HTMLElement &&
        target instanceof window_.HTMLElement &&
        (target.isContentEditable ||
          ['', 'true', 'plaintext-only'].includes(
            (target.getAttribute('contenteditable') ?? 'false').trim().toLowerCase(),
          ) ||
          target.getAttribute('role') === 'textbox')),
    );
    if (acceptsPaste) break;
    const root = target.getRootNode?.();
    target =
      target.parentElement ||
      (window_.ShadowRoot && root instanceof window_.ShadowRoot ? root.host : null);
  }
  if (!target?.isConnected) {
    return {
      connected: false,
      pendingUpload: false,
      elementCount: 0,
      mediaCount: 0,
      previewCount: 0,
      targetMarkupHash: '',
      targetTextHash: '',
      previewHash: '',
    };
  }
  let observationRoot = target;
  for (let depth = 0; depth < 6; depth += 1) {
    const root = observationRoot.getRootNode?.();
    const parent =
      observationRoot.parentElement ||
      (window_.ShadowRoot && root instanceof window_.ShadowRoot ? root.host : null);
    if (!parent) break;
    observationRoot = parent;
  }
  const mediaSelector = 'img, canvas, video, object, embed, [role="img"]';
  const previewHintPattern =
    /(?:^|[-_\s:])(?:attachment|upload|image|photo|picture|preview|file)(?:$|[-_\s:])/i;
  const elements = Array.from(observationRoot.querySelectorAll('*'));
  const previews: Element[] = [];
  const previewParts: string[] = [];
  let mediaCount = 0;
  let pendingUpload = false;
  for (const candidate of elements) {
    const isMedia = candidate.matches(mediaSelector);
    if (isMedia) mediaCount += 1;
    let preview = isMedia;
    if (!preview && previewHintPattern.test(candidate.tagName)) {
      preview = true;
    }
    if (!preview) {
      for (const name of candidate.getAttributeNames()) {
        if (
          previewHintPattern.test(name) ||
          previewHintPattern.test(candidate.getAttribute(name) || '')
        ) {
          preview = true;
          break;
        }
      }
    }
    if (!preview) {
      const inlineStyle = candidate.getAttribute('style') || '';
      if (/url\s*\(/i.test(inlineStyle)) {
        preview = true;
      } else if (candidate.hasAttribute('class') || inlineStyle.length > 0) {
        const backgroundImage = window_.getComputedStyle(candidate).backgroundImage;
        if (backgroundImage !== 'none' && /url\s*\(/i.test(backgroundImage)) {
          preview = true;
        }
      }
    }
    if (preview) {
      previews.push(candidate);
      if (
        /(?:^|[-_\s:])(?:loading|pending|progress|uploading)(?:$|[-_\s:])/i.test(
          [
            candidate.getAttribute('class') || '',
            candidate.getAttribute('data-state') || '',
            candidate.getAttribute('aria-busy') || '',
          ].join(' '),
        )
      ) {
        pendingUpload = true;
      }
      previewParts.push(
        [
          candidate.tagName,
          candidate.getAttribute('class') || '',
          candidate.getAttribute('aria-label') || '',
          candidate.getAttribute('data-state') || '',
          candidate.getAttribute('data-type') || '',
          candidate.getAttribute('src') || '',
          candidate.getAttribute('style') || '',
        ].join('\u001f'),
      );
    }
  }
  const values = [
    target instanceof window_.HTMLElement ? target.innerHTML : '',
    target.textContent || '',
    previewParts.join('\u001e'),
  ];
  const hashes: string[] = [];
  for (const value of values) {
    let result = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      result ^= value.charCodeAt(index);
      result = Math.imul(result, 0x01000193);
    }
    hashes.push((result >>> 0).toString(16).padStart(8, '0'));
  }
  return {
    connected: true,
    pendingUpload,
    elementCount: elements.length,
    mediaCount,
    previewCount: previews.length,
    targetMarkupHash: hashes[0] ?? '',
    targetTextHash: hashes[1] ?? '',
    previewHash: hashes[2] ?? '',
  };
}

const IMAGE_PASTE_STATE_FUNCTION = readImagePasteState.toString();

/** Stages one bounded task-owned image for a subsequent trusted browser paste command. */
export async function stageImageOnSystemClipboard(
  this: unknown,
  base64: string,
  mimeType: string,
): Promise<Readonly<Record<string, unknown>>> {
  const __chatbrowserxSystemClipboardImage = true;
  void __chatbrowserxSystemClipboardImage;
  const source = this as (Node & { readonly document?: Document }) | null;
  const document_ = source?.ownerDocument ?? source?.document;
  const window_ = document_?.defaultView;
  const ClipboardItemConstructor = window_?.ClipboardItem;
  if (
    !document_ ||
    !window_ ||
    !ClipboardItemConstructor ||
    typeof window_.navigator.clipboard?.write !== 'function' ||
    typeof window_.atob !== 'function'
  ) {
    return { staged: false, reason: 'system_clipboard_unavailable' };
  }
  try {
    const binary = window_.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const blob = new window_.Blob([bytes], { type: mimeType });
    await window_.navigator.clipboard.write([new ClipboardItemConstructor({ [mimeType]: blob })]);
    if (window_.HTMLElement && source instanceof window_.HTMLElement) {
      source.focus({ preventScroll: true });
    }
    return { staged: true };
  } catch {
    return { staged: false, reason: 'system_clipboard_rejected' };
  }
}

const STAGE_SYSTEM_CLIPBOARD_IMAGE_FUNCTION = stageImageOnSystemClipboard.toString();

/** Self-contained DOM probe serialized into the target realm by Runtime.callFunctionOn. */
export function inspectEditorTarget(this: unknown): {
  readonly editor: boolean;
  readonly custom: boolean;
  readonly connected: boolean;
  readonly value: string;
} {
  const __chatbrowserxEditorTargetInfo = true;
  void __chatbrowserxEditorTargetInfo;
  const source = this as {
    readonly ownerDocument?: Document;
    readonly document?: Document;
    readonly parentElement?: Element | null;
    getRootNode?(): Node;
  } | null;
  const document_ = source?.ownerDocument ?? source?.document;
  const window_ = document_?.defaultView;
  if (!window_?.Node || !source || !(source instanceof window_.Node)) {
    return { editor: false, custom: false, connected: false, value: '' };
  }
  const isElement = (candidate: unknown): candidate is Element =>
    Boolean(window_.Element && candidate instanceof window_.Element);
  const composedParent = (candidate: Node): Element | null => {
    if (candidate.parentElement) return candidate.parentElement;
    const root = candidate.getRootNode();
    return window_.ShadowRoot && root instanceof window_.ShadowRoot && isElement(root.host)
      ? root.host
      : null;
  };
  let current: Element | null = isElement(source) ? source : composedParent(source);
  let editorElement: Element | null = null;
  let monacoRoot: Element | null = null;
  let editor = false;
  let custom = false;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const role = (current.getAttribute('role') || '').trim().toLowerCase();
    const roleDescription = (current.getAttribute('aria-roledescription') || '')
      .trim()
      .toLowerCase();
    const classHint = current.getAttribute('class') || '';
    const classTokens = classHint.split(/\s+/);
    const monaco = classTokens.some((token) => /(?:^|[-_])monaco(?:$|[-_])/i.test(token));
    if (monaco) monacoRoot ||= current;
    const declaredContentEditable = current.getAttribute('contenteditable');
    const contentEditable = (declaredContentEditable ?? '').trim().toLowerCase();
    const contentEditableHost =
      window_.HTMLElement &&
      current instanceof window_.HTMLElement &&
      (current.isContentEditable ||
        (declaredContentEditable !== null &&
          (contentEditable === '' ||
            contentEditable === 'true' ||
            contentEditable === 'plaintext-only')));
    if (
      contentEditableHost ||
      (window_.HTMLInputElement && current instanceof window_.HTMLInputElement) ||
      (window_.HTMLTextAreaElement && current instanceof window_.HTMLTextAreaElement)
    ) {
      editor = true;
      editorElement ||= current;
    }
    if (
      role === 'code' ||
      role === 'application' ||
      roleDescription.includes('code editor') ||
      classTokens.some(
        (token) =>
          /(?:^|[-_])(?:monaco|codemirror)(?:$|[-_])/i.test(token) ||
          /^ace[-_]editor(?:$|[-_])/i.test(token),
      )
    ) {
      editor = true;
      custom = true;
    }
    const root = current.getRootNode();
    current =
      current.parentElement ||
      (window_.ShadowRoot && root instanceof window_.ShadowRoot && isElement(root.host)
        ? root.host
        : null);
  }
  const valueElement = editorElement ?? (isElement(source) ? source : composedParent(source));
  let value =
    valueElement && 'value' in valueElement && typeof valueElement.value === 'string'
      ? valueElement.value
      : ((valueElement as HTMLElement | null)?.innerText ?? valueElement?.textContent ?? '');
  const monacoApi = (
    window_ as typeof window_ & {
      readonly monaco?: {
        readonly editor?: {
          getEditors?(): readonly {
            getDomNode?(): HTMLElement | null;
            getModel?(): { getValue?(): unknown } | null;
          }[];
        };
      };
    }
  ).monaco?.editor;
  if (monacoRoot && typeof monacoApi?.getEditors === 'function') {
    const matchingEditors = monacoApi.getEditors().filter((candidate) => {
      const domNode = candidate.getDomNode?.();
      return Boolean(
        domNode &&
        (domNode === monacoRoot || domNode.contains(source) || monacoRoot.contains(domNode)),
      );
    });
    if (matchingEditors.length === 1) {
      const modelValue = matchingEditors[0]?.getModel?.()?.getValue?.();
      if (typeof modelValue === 'string') value = modelValue;
    }
  }
  return {
    editor,
    custom,
    connected: valueElement?.isConnected === true,
    value,
  };
}

const EDITOR_TARGET_INFO_FUNCTION = inspectEditorTarget.toString();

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
  if (signal.aborted) throw new DOMException('Browser action was aborted.', 'AbortError');
}

function isFatalDebuggerError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortFailure(error)) return true;
  return error instanceof DebuggerTransportError && error.code === 'COMMAND_TIMEOUT';
}

function clipEditorValue(value: string): string {
  if (value.length <= MAX_EDITOR_VALUE_CHARS) return value;
  return `${value.slice(0, EDITOR_VALUE_EDGE_CHARS)}\n${value.slice(-EDITOR_VALUE_EDGE_CHARS)}`;
}

function waitForDomStableExpression(quietMs: number, timeoutMs: number): string {
  const quiet = Math.max(0, Math.trunc(quietMs));
  const timeout = Math.max(0, Math.trunc(timeoutMs));
  return `(() => {
  const __chatbrowserxDomStable = true;
  void __chatbrowserxDomStable;
  const quiet = ${String(quiet)};
  const timeout = ${String(timeout)};
  const root = document.documentElement || document.body || document;
  if (typeof MutationObserver !== 'function' || !root) {
    return Promise.resolve({ unsupported: true });
  }
  return new Promise((resolve) => {
    let settled = false;
    let quietTimer = null;
    let timeoutTimer = null;
    let observer = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (observer) observer.disconnect();
      resolve({ settled: ok });
    };
    const scheduleQuiet = () => {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => done(true), quiet);
    };
    observer = new MutationObserver(() => {
      if (!settled) scheduleQuiet();
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    scheduleQuiet();
    timeoutTimer = setTimeout(() => done(false), timeout);
  });
})()`;
}

function quadRect(quad: readonly number[] | undefined): ViewportRect | undefined {
  if (!quad || quad.length < 8 || quad.some((coordinate) => !Number.isFinite(coordinate))) {
    return undefined;
  }
  const xs = [quad[0], quad[2], quad[4], quad[6]].filter(
    (value): value is number => value !== undefined,
  );
  const ys = [quad[1], quad[3], quad[5], quad[7]].filter(
    (value): value is number => value !== undefined,
  );
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const height = Math.max(...ys) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

interface PreparedElementTarget {
  readonly reference: ResolvedElementRef;
  readonly session: DebuggerSession;
  readonly point: Point;
  readonly rect: ViewportRect;
}

interface EditorTargetInfo {
  readonly editor: boolean;
  readonly custom: boolean;
  readonly connected?: boolean;
  readonly value: string;
}

interface RefStateObservation {
  readonly target?: ObservedElementRefState;
  readonly rebound: boolean;
  readonly changes: readonly Readonly<{
    ref: string;
    state: readonly string[];
  }>[];
}

interface RuntimeSelectionState {
  readonly observable: boolean;
  readonly selected?: boolean;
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

function axValue(value: Protocol.Accessibility.AXValue | undefined): string | null {
  return typeof value?.value === 'string' ? value.value.replace(/\r\n?/g, '\n') : null;
}

function axBoolean(value: Protocol.Accessibility.AXValue | undefined): boolean {
  return value?.value === true;
}

function axEditable(value: Protocol.Accessibility.AXValue | undefined): boolean {
  return value?.value === true || value?.value === 'richtext' || value?.value === 'plaintext';
}

function focusedEditableValue(nodes: readonly Protocol.Accessibility.AXNode[]): string | null {
  const editable = nodes.filter((node) => {
    if (node.ignored) return false;
    const role = axValue(node.role)?.toLowerCase();
    return (
      role === 'textbox' ||
      role === 'searchbox' ||
      (node.properties ?? []).some(
        (property) => property.name === 'editable' && axEditable(property.value),
      )
    );
  });
  const focused = editable.find((node) =>
    (node.properties ?? []).some(
      (property) => property.name === 'focused' && axBoolean(property.value),
    ),
  );
  return axValue(focused?.value);
}

function evaluatedEditableValue(response: Protocol.Runtime.EvaluateResponse): string | null {
  return response.exceptionDetails === undefined && typeof response.result.value === 'string'
    ? response.result.value.replace(/\r\n?/g, '\n')
    : null;
}

const EDITOR_PLACEHOLDER = /(?:\u200b|\u200c|\u200d|\u2060|\ufeff)/u;
const EDITOR_PLACEHOLDER_GLOBAL = /(?:\u200b|\u200c|\u200d|\u2060|\ufeff)/gu;
const EDITOR_PLACEHOLDER_SUFFIX = /^(?:\s|\u200b|\u200c|\u200d|\u2060|\ufeff)*$/u;

function substantiveEditorLines(value: string): readonly string[] {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(EDITOR_PLACEHOLDER_GLOBAL, '')
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

function verifiesRichTextReplacement(actual: string, expected: string): boolean {
  const expectedLines = substantiveEditorLines(expected);
  if (expectedLines.length === 0) return false;
  const actualLines = substantiveEditorLines(actual);
  return (
    (actualLines.length === expectedLines.length &&
      actualLines.every((line, index) => line === expectedLines[index])) ||
    actualLines.join(' ').replace(/\s+/gu, ' ').trim() ===
      expectedLines.join(' ').replace(/\s+/gu, ' ').trim()
  );
}

function verifiesReplacement(actual: string | null, expected: string): boolean {
  if (actual === expected) return true;
  if (actual === null) return false;
  const expectedIndex = actual.indexOf(expected);
  if (expectedIndex >= 0) {
    const prefix = actual.slice(0, expectedIndex);
    const suffix = actual.slice(expectedIndex + expected.length);
    const boundary = `${prefix}${suffix}`;
    if (
      EDITOR_PLACEHOLDER.test(boundary) &&
      EDITOR_PLACEHOLDER_SUFFIX.test(prefix) &&
      EDITOR_PLACEHOLDER_SUFFIX.test(suffix)
    ) {
      return true;
    }
  }
  return verifiesRichTextReplacement(actual, expected);
}

function verifiesInput(actual: string | null, expected: string, replace: boolean, before: string) {
  return replace
    ? verifiesReplacement(actual, expected)
    : expected.length === 0 || (actual !== null && actual !== before && actual.includes(expected));
}

function normalizeInputValue(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function inputValueHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function inputVerification(actual: string, expected: string) {
  const normalizedActual = normalizeInputValue(actual);
  const normalizedExpected = normalizeInputValue(expected);
  return {
    valueLength: normalizedActual.length,
    valueHash: inputValueHash(normalizedActual),
    prefixMatch: normalizedActual.startsWith(normalizedExpected),
    suffixMatch: normalizedActual.endsWith(normalizedExpected),
  };
}

function expectedSelectionAfterClick(role: string, selected: boolean): boolean {
  return role === 'radio' || role === 'option' ? true : !selected;
}

function booleanAxValue(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === 1) return true;
  if (value === false || value === 'false' || value === 0) return false;
  return undefined;
}

function partialAxSelectionState(
  response: Protocol.Accessibility.GetPartialAXTreeResponse,
  backendNodeId: number,
  role: string,
): boolean | undefined {
  const node = response.nodes.find(
    (candidate) => candidate.backendDOMNodeId === backendNodeId && !candidate.ignored,
  );
  if (!node) return undefined;
  const preferred = role === 'option' ? ['selected', 'checked'] : ['checked', 'selected'];
  for (const name of preferred) {
    const property = (node.properties ?? []).find((candidate) => candidate.name === name);
    const value = booleanAxValue(property?.value.value);
    if (value !== undefined) return value;
  }
  return undefined;
}

function runtimeSelectionState(
  response: Protocol.Runtime.CallFunctionOnResponse,
): boolean | undefined {
  if (response.exceptionDetails !== undefined || typeof response.result.value !== 'object') {
    return undefined;
  }
  const value = response.result.value as RuntimeSelectionState | null;
  return value?.observable === true && typeof value.selected === 'boolean'
    ? value.selected
    : undefined;
}

function selectionState(
  current: readonly string[],
  role: string,
  selected: boolean,
): readonly string[] {
  const property = role === 'option' ? 'selected' : 'checked';
  return [
    selected ? property : `${property}=false`,
    ...current.filter(
      (value) =>
        value !== 'checked' &&
        value !== 'checked=false' &&
        value !== 'selected' &&
        value !== 'selected=false',
    ),
  ];
}

function parsedImagePasteState(value: unknown): ImagePasteState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const state = value as Partial<ImagePasteState>;
  return state.connected === true &&
    typeof state.pendingUpload === 'boolean' &&
    typeof state.elementCount === 'number' &&
    Number.isSafeInteger(state.elementCount) &&
    typeof state.mediaCount === 'number' &&
    Number.isSafeInteger(state.mediaCount) &&
    typeof state.previewCount === 'number' &&
    Number.isSafeInteger(state.previewCount) &&
    typeof state.targetMarkupHash === 'string' &&
    typeof state.targetTextHash === 'string' &&
    typeof state.previewHash === 'string'
    ? (state as ImagePasteState)
    : undefined;
}

function hasImagePasteEvidence(before: ImagePasteState, after: ImagePasteState): boolean {
  return (
    after.mediaCount > before.mediaCount ||
    after.previewCount > before.previewCount ||
    after.previewHash !== before.previewHash ||
    (after.targetMarkupHash !== before.targetMarkupHash &&
      after.targetTextHash === before.targetTextHash)
  );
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
          await this.#verifySubmittedInput(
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
          ...(value.submit ? { submissionVerified: true } : {}),
          strategy: trustedInput ? 'trusted_input' : 'cdp_ref',
          verified: true,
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
        const [fromPointer, toPointer] = await Promise.all([
          this.#pointerPoint(snapshot, from.session, from.point),
          this.#pointerPoint(snapshot, to.session, to.point),
        ]);
        await this.#showPointer(tabId, toPointer, fromPointer, 'drag');
        await this.#drag(from.session, from.point, to.point);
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
      const viewport =
        metrics.cssVisualViewport ??
        metrics.cssLayoutViewport ??
        metrics.visualViewport ??
        metrics.layoutViewport;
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
    if (!objectId) return { editor: false, custom: false, value: '' };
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
    const value = response.result.value as
      | {
          readonly editor?: unknown;
          readonly custom?: unknown;
          readonly connected?: unknown;
          readonly value?: unknown;
        }
      | undefined;
    return {
      editor: response.exceptionDetails === undefined && value?.editor === true,
      custom: response.exceptionDetails === undefined && value?.custom === true,
      ...(response.exceptionDetails === undefined && typeof value?.connected === 'boolean'
        ? { connected: value.connected }
        : {}),
      value: typeof value?.value === 'string' ? clipEditorValue(value.value) : '',
    };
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
        try {
          if (!verified) {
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
        if (!verified) {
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

  /** Requires submitted text to leave the editable surface or trigger navigation before reporting mutation success. */
  async #verifySubmittedInput(
    target: PreparedElementTarget,
    text: string,
    replace: boolean,
    before: string,
    beforeSubmitUrl: string | null,
    rootSession: DebuggerSession,
    signal: AbortSignal,
  ): Promise<void> {
    if (text.length === 0) return;
    const expected = normalizeInputValue(text);
    const settleDeadline = Date.now() + INPUT_SETTLE_TIMEOUT_MS;
    const submitted = await (async (): Promise<boolean> => {
      try {
        return await this.#withElementObject(
          target.session,
          target.reference.backendNodeId,
          async (objectId) => {
            let polling = true;
            do {
              throwIfAborted(signal);
              let observed: string;
              try {
                const exact = await this.#editorTargetInfo(target, objectId);
                if (exact.connected === false) return true;
                if (exact.connected === true && !exact.editor) return true;
                observed = normalizeInputValue(exact.value);
              } catch (error) {
                if (isFatalDebuggerError(error, signal)) throw error;
                return true;
              }
              if (!verifiesInput(observed, expected, replace, before)) return true;
              if (beforeSubmitUrl !== null) {
                const currentUrl = await this.#currentUrl(rootSession);
                if (currentUrl !== null && currentUrl !== beforeSubmitUrl) return true;
              }
              if (Date.now() >= settleDeadline) {
                polling = false;
              } else {
                await this.#delay(
                  Math.min(INPUT_POLL_INTERVAL_MS, settleDeadline - Date.now()),
                  signal,
                );
              }
            } while (polling);
            return false;
          },
        );
      } catch (error) {
        if (isFatalDebuggerError(error, signal)) throw error;
        return true;
      }
    })();
    if (submitted) return;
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
    const viewport =
      metrics.cssVisualViewport ??
      metrics.cssLayoutViewport ??
      metrics.visualViewport ??
      metrics.layoutViewport;
    const content = metrics.cssContentSize ?? metrics.contentSize;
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
