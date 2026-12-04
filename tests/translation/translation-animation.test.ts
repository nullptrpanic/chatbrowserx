import { afterEach, expect, it, vi } from 'vitest';
import {
  classifyTranslationStyleChange,
  hasLiveTranslationAnimation,
} from '../../src/page/translation/translation-animation';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['', '', 'none'],
  ['color:red', 'color:red', 'none'],
  ['', 'background-color:blue', 'appearance'],
  ['background-size:0px 1.4px', 'background-size:100% 1.4px', 'appearance'],
  ['background-position:0 100%', 'background-position:100% 100%', 'appearance'],
  ['text-underline-offset:2px', 'text-underline-offset:4px', 'appearance'],
  ['box-shadow:none', 'box-shadow:0 16px 32px -16px #0002', 'appearance'],
  ['', 'box-shadow:0 16px 32px -16px #0002;height:32px', 'layout'],
  ['font-size:12px', 'font-size:18px', 'layout'],
  ['', 'transform:translateY(3px);color:red', 'motion'],
  ['', 'translate:2px', 'motion'],
  ['', 'top:2px', 'motion'],
  ['', 'left:4px', 'motion'],
  ['left:4px', '', 'motion'],
  ['left:4px', 'left:4px!important', 'motion'],
])('classifies complete source style changes %s → %s as %s', (before, after, expected) => {
  const a = document.createElement('div').style,
    b = document.createElement('div').style;
  a.cssText = before;
  b.cssText = after;
  expect(classifyTranslationStyleChange(a, b)).toBe(expected);
});

it('treats decorative link underline keyframe animations as stationary, not live motion', () => {
  class FakeKeyframeEffect {
    constructor(private readonly keyframes: Record<string, string | number>[]) {}
    getKeyframes() {
      return this.keyframes;
    }
  }
  vi.stubGlobal('KeyframeEffect', FakeKeyframeEffect);

  const link = document.createElement('a');
  link.textContent = 'AWS Identity and Access Management (IAM) Access Analyzer';
  document.body.append(link);
  vi.spyOn(link, 'getBoundingClientRect').mockReturnValue(new DOMRect(48, 100, 312, 38));

  const makeAnimation = (keyframes: Record<string, string | number>[]) =>
    ({
      playState: 'running',
      pending: false,
      effect: new FakeKeyframeEffect(keyframes),
    }) as unknown as Animation;

  link.getAnimations = () => [
    makeAnimation([
      { offset: 0, computedOffset: 0, backgroundSize: '0px 1.4px' },
      { offset: 1, computedOffset: 1, backgroundSize: '100% 1.4px' },
    ]),
  ];
  expect(hasLiveTranslationAnimation(link)).toBe(false);

  // Mixed decorative + real motion must still remain live.
  link.getAnimations = () => [
    makeAnimation([
      { offset: 0, computedOffset: 0, backgroundSize: '0px 1.4px', transform: 'translateX(0px)' },
      { offset: 1, computedOffset: 1, backgroundSize: '100% 1.4px', transform: 'translateX(8px)' },
    ]),
  ];
  expect(hasLiveTranslationAnimation(link)).toBe(true);
  link.remove();
});
