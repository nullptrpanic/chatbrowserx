export interface ImagePasteState {
  readonly connected: boolean;
  readonly pendingUpload: boolean;
  readonly elementCount: number;
  readonly mediaCount: number;
  readonly previewCount: number;
  readonly targetMarkupHash: string;
  readonly targetTextHash: string;
  readonly previewHash: string;
}

export const SELECT_FUNCTION = `function(value) {
  const window_ = this?.ownerDocument?.defaultView;
  const SelectCtor = window_?.HTMLSelectElement ?? globalThis.HTMLSelectElement;
  if (!SelectCtor || !(this instanceof SelectCtor)) return { ok: false, reason: 'not_select' };
  const matchingOption = Array.from(this.options).find(
    (option) =>
      option.value === value && !option.disabled && !option.closest('optgroup[disabled]'),
  );
  if (!matchingOption) {
    return { ok: false, reason: 'option_not_found', value: this.value };
  }
  const valueSetter = Object.getOwnPropertyDescriptor(SelectCtor.prototype, 'value')?.set;
  if (valueSetter) valueSetter.call(this, value);
  else this.value = value;
  const EventCtor = window_?.Event ?? Event;
  this.dispatchEvent(new EventCtor('input', { bubbles: true }));
  this.dispatchEvent(new EventCtor('change', { bubbles: true }));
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

export const SCROLL_ELEMENT_FUNCTION = `function(deltaX, deltaY) {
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

export const READ_SCROLL_STATE_FUNCTION = `function() {
  const __chatbrowserxScrollState = true;
  void __chatbrowserxScrollState;
  ${SCROLL_TARGET_SETUP}
  return { found: true, ...state(target) };
}`;

export const CLICK_ELEMENT_FUNCTION = `function() {
  if (!this || typeof this.click !== 'function') return { dispatched: false };
  this.click();
  return { dispatched: true };
}`;

export const READ_SELECTION_STATE_FUNCTION = `function(role) {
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

export const FIND_ACTIONABLE_POINT_FUNCTION = `function(points) {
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

export const FOCUSED_EDITABLE_VALUE_EXPRESSION = `(() => {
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

export const INSERT_FOCUSED_TEXT_FUNCTION = `function(text, replace, customEditor) {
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

export const FIND_IMAGE_FILE_INPUT_TRIGGER_FUNCTION = findImageFileInputTrigger.toString();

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
    const src =
      'currentSrc' in candidate && typeof candidate.currentSrc === 'string'
        ? candidate.currentSrc
        : candidate.getAttribute('src') || '';
    return [
      src,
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

export const PASTE_IMAGE_FUNCTION = pasteImageIntoEditor.toString();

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

export const IMAGE_PASTE_STATE_FUNCTION = readImagePasteState.toString();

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

export const STAGE_SYSTEM_CLIPBOARD_IMAGE_FUNCTION = stageImageOnSystemClipboard.toString();

/** Self-contained DOM probe serialized into the target realm by Runtime.callFunctionOn. */
export function inspectEditorTarget(this: unknown): {
  readonly editor: boolean;
  readonly custom: boolean;
  readonly connected: boolean;
  readonly focused: boolean;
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
    return { editor: false, custom: false, connected: false, focused: false, value: '' };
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
  const containsComposed = (ancestor: Element | null, descendant: Element | null): boolean => {
    if (!ancestor || !descendant) return false;
    let node: Element | null = descendant;
    for (let depth = 0; node && depth < 32; depth += 1) {
      if (node === ancestor) return true;
      node = composedParent(node);
    }
    return false;
  };
  const targetElement = isElement(source) ? source : composedParent(source);
  let current: Element | null = targetElement;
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
  let active: Element | null = document_?.activeElement ?? null;
  for (let depth = 0; active && depth < 16; depth += 1) {
    if (active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    break;
  }
  const labelControl =
    window_.HTMLLabelElement && targetElement instanceof window_.HTMLLabelElement
      ? targetElement.control
      : null;
  const focused = Boolean(
    active &&
    (containsComposed(targetElement, active) ||
      containsComposed(editorElement, active) ||
      containsComposed(monacoRoot, active) ||
      containsComposed(labelControl, active)),
  );
  const valueElement = editorElement ?? targetElement;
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
    focused,
    value,
  };
}

export const EDITOR_TARGET_INFO_FUNCTION = inspectEditorTarget.toString();

/** Self-contained DOM probe verifying that document focus still belongs to the intended editor target. */
export function verifyEditorFocus(this: unknown): { readonly focused: boolean } {
  const __chatbrowserxVerifyEditorFocus = true;
  void __chatbrowserxVerifyEditorFocus;
  const source = this as {
    readonly ownerDocument?: Document;
    readonly document?: Document;
    readonly parentElement?: Element | null;
    getRootNode?(): Node;
  } | null;
  const document_ = source?.ownerDocument ?? source?.document;
  const window_ = document_?.defaultView;
  if (!window_?.Node || !source || !(source instanceof window_.Node)) {
    return { focused: false };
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
  const containsComposed = (ancestor: Element | null, descendant: Element | null): boolean => {
    if (!ancestor || !descendant) return false;
    let node: Element | null = descendant;
    for (let depth = 0; node && depth < 32; depth += 1) {
      if (node === ancestor) return true;
      node = composedParent(node);
    }
    return false;
  };
  const targetElement = isElement(source) ? source : composedParent(source);
  let current: Element | null = targetElement;
  let editorElement: Element | null = null;
  let monacoRoot: Element | null = null;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const classTokens = (current.getAttribute('class') || '').split(/\s+/);
    if (classTokens.some((token) => /(?:^|[-_])monaco(?:$|[-_])/i.test(token))) {
      monacoRoot ||= current;
    }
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
      editorElement ||= current;
    }
    current = composedParent(current);
  }
  let active: Element | null = document_?.activeElement ?? null;
  for (let depth = 0; active && depth < 16; depth += 1) {
    if (active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    break;
  }
  const labelControl =
    window_.HTMLLabelElement && targetElement instanceof window_.HTMLLabelElement
      ? targetElement.control
      : null;
  return {
    focused: Boolean(
      active &&
      (containsComposed(targetElement, active) ||
        containsComposed(editorElement, active) ||
        containsComposed(monacoRoot, active) ||
        containsComposed(labelControl, active)),
    ),
  };
}

export const VERIFY_EDITOR_FOCUS_FUNCTION = verifyEditorFocus.toString();

export function waitForDomStableExpression(quietMs: number, timeoutMs: number): string {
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
