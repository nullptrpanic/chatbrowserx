import { expect, it } from 'vitest';
import {
  isLikelyUntranslatedProse,
  translateTexts,
  translationTextsSchema,
} from '../../src/translation/region-translation';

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

it('rejects verbatim untranslated English prose for zh-CN while keeping translated siblings and short terms', async () => {
  const untouchedBullet =
    '<m0>AWS Identity and Access Management (IAM) Access Analyzer</m0> uses automated reasoning to analyze public and cross-account access paths, and to verify which principals across your organization can reach critical resources.';
  const translatedBullet =
    '<m0>AWS Greenlight</m0> 使用自动推理来确保 AI 代理在您定义的边界内运行并专注于任务。';
  const shortBrand = 'AWS Greenlight';

  expect(isLikelyUntranslatedProse(untouchedBullet, untouchedBullet, 'zh-CN')).toBe(true);
  expect(isLikelyUntranslatedProse(untouchedBullet, translatedBullet, 'zh-CN')).toBe(false);
  expect(isLikelyUntranslatedProse(shortBrand, shortBrand, 'zh-CN')).toBe(false);
  expect(isLikelyUntranslatedProse(untouchedBullet, untouchedBullet, 'en')).toBe(false);

  // Typography normalization (em-dash -> hyphen, curly apostrophe -> straight) or minor
  // drift with zero target-script characters must still be caught as untranslated prose.
  const curlySource =
    '<m0>Supporting action controls</m0>—analyze the policies that define an agent’s permissions and support runtime policy enforcement that allows or blocks tool requests.';
  const asciiEcho =
    "<m0>Supporting action controls</m0> - analyze the policies that define an agent's permissions and support runtime policy enforcement that allows or blocks tool requests.";
  expect(isLikelyUntranslatedProse(curlySource, asciiEcho, 'zh-CN')).toBe(true);
  expect(
    isLikelyUntranslatedProse(
      curlySource,
      '<m0>Supporting action controls</m0> - analyze policies that define agent permissions and allow or block tool requests.',
      'zh-CN',
    ),
  ).toBe(true);
  expect(
    isLikelyUntranslatedProse(
      curlySource,
      '<m0>Supporting action controls</m0>——分析定义代理权限的策略并支持运行时策略执行。',
      'zh-CN',
    ),
  ).toBe(false);

  const updates: number[] = [];
  const result = await translateTexts(
    {
      async *stream() {
        yield {
          type: 'text.delta',
          delta: JSON.stringify({
            blocks: [
              { id: 'b1', translation: untouchedBullet },
              { id: 'b2', translation: translatedBullet },
              { id: 'b3', translation: shortBrand },
            ],
          }),
        };
        yield { type: 'response.completed', responseId: 'r2', usage: null };
      },
    },
    [
      { id: 'b1', text: untouchedBullet },
      {
        id: 'b2',
        text: '<m0>AWS Greenlight</m0> uses automated reasoning to keep AI agents within boundaries.',
      },
      { id: 'b3', text: shortBrand },
    ],
    'model',
    'medium',
    'zh-CN',
    new AbortController().signal,
    (partial) => updates.push(partial.blocks.length),
  );

  expect(result.blocks).toEqual([
    { id: 'b2', translation: translatedBullet },
    { id: 'b3', translation: shortBrand },
  ]);
  expect(updates).toEqual([1, 2]);
});
