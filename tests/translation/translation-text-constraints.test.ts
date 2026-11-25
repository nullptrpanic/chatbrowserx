import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslationGeometry } from '../../src/page/translation/translation-geometry';
import {
  applyTranslationTextConstraints,
  readTranslationTextConstraints,
} from '../../src/page/translation/translation-text-constraints';

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  const create = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() =>
    Object.assign(create(), {
      getClientRects: () => [new DOMRect(0, 0, 100, 20)],
      getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
    }),
  );
});

it('limits constraint geometry reads to admitted copies instead of a large hidden subtree', () => {
  document.body.innerHTML =
    '<main><p style="text-overflow:ellipsis;overflow-x:hidden">Visible title</p><div hidden>' +
    '<span></span>'.repeat(8000) +
    '</div></main>';
  const root = document.querySelector('main');
  const paragraph = document.querySelector('p');
  const hidden = document.querySelector('div');
  const node = paragraph?.firstChild;
  if (!root || !paragraph || !hidden || !node) throw new Error('Missing constraint fixture');
  const copies = new Map<Node, Node>(
    [root, paragraph, node].map((node) => [node, node.cloneNode(false)]),
  );
  const geometry = createTranslationGeometry(window);
  const reads = vi.spyOn(geometry, 'facts');
  const constraints = readTranslationTextConstraints(
    root,
    undefined,
    [],
    geometry,
    { x: 0, y: 0, width: 600, height: 100 },
    copies,
  );
  expect(reads.mock.calls.filter(([el]) => el.parentElement === hidden)).toHaveLength(0);
  expect(constraints.labels.map((label) => label.source)).toEqual([paragraph]);
  expect(paragraph.textContent).toBe('Visible title');
});

it('does not scan an omitted sibling when deriving constraints for a sliced flow parent', () => {
  document.body.innerHTML =
    '<main style="-webkit-line-clamp:2"><section><p>First</p></section><section><p>Second</p></section><div><span>Live sibling</span></div></main>';
  const root = document.querySelector('main');
  const omitted = document.querySelector('div');
  if (!root || !omitted) throw new Error('Missing sliced-flow fixture');
  const children = [...root.querySelectorAll('section')];
  const admitted: Node[] = [root];
  for (const child of children) {
    const paragraph = child.firstChild;
    const node = paragraph?.firstChild;
    if (!paragraph || !node) throw new Error('Missing sliced-flow paragraph');
    admitted.push(child, paragraph, node);
  }
  const copies = new Map<Node, Node>(admitted.map((node) => [node, node.cloneNode(false)]));
  const geometry = createTranslationGeometry(window);
  const reads = vi.spyOn(geometry, 'facts');
  readTranslationTextConstraints(
    root,
    children,
    [],
    geometry,
    { x: 0, y: 0, width: 600, height: 100 },
    copies,
  );
  expect(reads.mock.calls.some(([el]) => omitted.contains(el))).toBe(false);
});

describe('applyTranslationTextConstraints idempotency and zero font-size safety', () => {
  it('avoids NaN/Infinity when font-size is 0 and avoids nesting min() across repeated runs', () => {
    const source = document.createElement('div');
    source.style.display = 'block';
    source.style.fontSize = '0px';
    source.style.height = '24px';
    source.style.overflowX = 'hidden';
    source.style.textOverflow = 'ellipsis';
    source.style.maxWidth = '200px';
    source.textContent = 'Label';
    document.body.append(source);
    vi.spyOn(source, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 120, 24));

    const copy = document.createElement('div');
    copy.style.maxWidth = '200px';
    const span = document.createElement('span');
    span.textContent = 'Translated label';
    copy.append(span);
    document.body.append(copy);

    const copies = new Map<Node, Node>([[source, copy]]);
    const geometry = createTranslationGeometry(window);
    const plan = readTranslationTextConstraints(
      source,
      undefined,
      [],
      geometry,
      { x: 0, y: 0, width: 400, height: 100 },
      copies,
    );
    expect(
      plan.labels.every((label) => Number.isFinite(label.lineLimit) && label.lineLimit >= 1),
    ).toBe(true);

    vi.stubGlobal('CSS', { supports: () => true });
    try {
      applyTranslationTextConstraints(plan, copies, [span]);
      const firstMaxWidth = copy.style.maxWidth;
      applyTranslationTextConstraints(plan, copies, [span]);
      expect(copy.style.maxWidth).toBe(firstMaxWidth);
      expect(copy.style.maxWidth).not.toContain('min(120px, min(');
    } finally {
      vi.unstubAllGlobals();
      source.remove();
      copy.remove();
    }
  });
});
