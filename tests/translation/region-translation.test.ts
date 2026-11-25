import { expect, it } from 'vitest';
import { translateTexts, translationTextsSchema } from '../../src/translation/region-translation';

it('accepts optional bounded context on text requests', () => {
  const input = { sessionId: 's', texts: [{ id: 'p', text: 'Save' }] };
  expect(translationTextsSchema.safeParse(input).success).toBe(true);
  expect(translationTextsSchema.safeParse({ ...input, context: '' }).success).toBe(true);
  expect(translationTextsSchema.safeParse({ ...input, context: 'a'.repeat(6000) }).success).toBe(
    true,
  );
  expect(translationTextsSchema.safeParse({ ...input, context: 'a'.repeat(6001) }).success).toBe(
    false,
  );
});

it('streams complete blocks incrementally even when translations contain braces and escaped quotes', async () => {
  const chunks = [
    '```json\n{"blocks":[{"id":"b1","translation":"Hello } \\"world\\""}',
    ',{"id":"b2","translation":"Second {block}"}]}',
    '\n```',
  ];
  const progressCounts: number[] = [];
  const result = await translateTexts(
    {
      async *stream() {
        for (const delta of chunks) yield { type: 'text.delta', delta };
        yield { type: 'response.completed', responseId: 'r1', usage: null };
      },
    },
    [
      { id: 'b1', text: 'One' },
      { id: 'b2', text: 'Two' },
    ],
    'model',
    'medium',
    'en',
    new AbortController().signal,
    (partial) => progressCounts.push(partial.blocks.length),
  );

  expect(progressCounts).toEqual([1, 2]);
  expect(result.blocks).toEqual([
    { id: 'b1', translation: 'Hello } "world"' },
    { id: 'b2', translation: 'Second {block}' },
  ]);
});
