import type { Protocol } from 'devtools-protocol';
import { isAbortFailure } from '../../shared/abort';
import { fnv1a32Hex } from '../../shared/hash';
import { DebuggerTransportError } from '../debugger/debugger-transport';
import type { ViewportRect } from '../observation/element-ref-store';
import type { ImagePasteState } from './action-scripts';

const MAX_EDITOR_VALUE_CHARS = 20_000;
const EDITOR_VALUE_EDGE_CHARS = 10_000;
const EDITOR_PLACEHOLDER = /(?:\u200b|\u200c|\u200d|\u2060|\ufeff)/u;
const EDITOR_PLACEHOLDER_GLOBAL = /(?:\u200b|\u200c|\u200d|\u2060|\ufeff)/gu;
const EDITOR_PLACEHOLDER_SUFFIX = /^(?:\s|\u200b|\u200c|\u200d|\u2060|\ufeff)*$/u;

export interface EditorTargetInfo {
  readonly editor: boolean;
  readonly custom: boolean;
  readonly connected?: boolean;
  readonly focused?: boolean;
  readonly readFailed?: boolean;
  readonly value: string;
}

export interface RuntimeSelectionState {
  readonly observable: boolean;
  readonly selected?: boolean;
}

export function isFatalDebuggerError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortFailure(error)) return true;
  return error instanceof DebuggerTransportError && error.code === 'COMMAND_TIMEOUT';
}

export function clipEditorValue(value: string): string {
  if (value.length <= MAX_EDITOR_VALUE_CHARS) return value;
  return `${value.slice(0, EDITOR_VALUE_EDGE_CHARS)}\n${value.slice(-EDITOR_VALUE_EDGE_CHARS)}`;
}

export function quadRect(quad: readonly number[] | undefined): ViewportRect | undefined {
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

export function axValue(value: Protocol.Accessibility.AXValue | undefined): string | null {
  return typeof value?.value === 'string' ? value.value.replace(/\r\n?/g, '\n') : null;
}

export function axBoolean(value: Protocol.Accessibility.AXValue | undefined): boolean {
  return value?.value === true;
}

export function axEditable(value: Protocol.Accessibility.AXValue | undefined): boolean {
  return value?.value === true || value?.value === 'richtext' || value?.value === 'plaintext';
}

export function focusedEditableValue(
  nodes: readonly Protocol.Accessibility.AXNode[],
): string | null {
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

export function evaluatedEditableValue(response: Protocol.Runtime.EvaluateResponse): string | null {
  return response.exceptionDetails === undefined && typeof response.result.value === 'string'
    ? response.result.value.replace(/\r\n?/g, '\n')
    : null;
}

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

export function verifiesReplacement(actual: string | null, expected: string): boolean {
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

export function verifiesInput(
  actual: string | null,
  expected: string,
  replace: boolean,
  before: string,
): boolean {
  return replace
    ? verifiesReplacement(actual, expected)
    : expected.length === 0 || (actual !== null && actual !== before && actual.includes(expected));
}

export function normalizeInputValue(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

export function inputVerification(actual: string, expected: string) {
  const normalizedActual = normalizeInputValue(actual);
  const normalizedExpected = normalizeInputValue(expected);
  return {
    valueLength: normalizedActual.length,
    valueHash: fnv1a32Hex(normalizedActual),
    prefixMatch: normalizedActual.startsWith(normalizedExpected),
    suffixMatch: normalizedActual.endsWith(normalizedExpected),
  };
}

export function expectedSelectionAfterClick(role: string, selected: boolean): boolean {
  return role === 'radio' || role === 'option' ? true : !selected;
}

export function booleanAxValue(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === 1) return true;
  if (value === false || value === 'false' || value === 0) return false;
  return undefined;
}

export function partialAxSelectionState(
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

export function runtimeSelectionState(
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

export function selectionState(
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

export function parsedImagePasteState(value: unknown): ImagePasteState | undefined {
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

export function hasImagePasteEvidence(before: ImagePasteState, after: ImagePasteState): boolean {
  return (
    after.mediaCount > before.mediaCount ||
    after.previewCount > before.previewCount ||
    after.previewHash !== before.previewHash ||
    (after.targetMarkupHash !== before.targetMarkupHash &&
      after.targetTextHash === before.targetTextHash)
  );
}
