import { describe, expect, it } from 'vitest';
import { charWidth, textWidth } from '../../src/srt/width.js';
import { WIDE_RANGES } from '../../src/srt/wideChars.js';

describe('charWidth（jsub.py の cw）', () => {
  it('全角・広い・曖昧（F・W・A）は1、それ以外は0.5', () => {
    expect(charWidth('あ')).toBe(1);
    expect(charWidth('Ａ')).toBe(1);
    expect(charWidth('…')).toBe(1);
    expect(charWidth('𠮟')).toBe(1);
    expect(charWidth('a')).toBe(0.5);
    expect(charWidth(' ')).toBe(0.5);
    expect(charWidth('ｱ')).toBe(0.5);
  });

  it('生成した範囲の両端とその外側を正しく判定する', () => {
    let prevEnd = -1;
    for (const [a, b] of WIDE_RANGES) {
      expect(charWidth(String.fromCodePoint(a))).toBe(1);
      expect(charWidth(String.fromCodePoint(b))).toBe(1);
      if (a - 1 > prevEnd) expect(charWidth(String.fromCodePoint(a - 1))).toBe(0.5);
      if (b + 1 <= 0x10ffff) expect(charWidth(String.fromCodePoint(b + 1))).toBe(0.5);
      prevEnd = b;
    }
  });
});

describe('textWidth', () => {
  it('文字ごとの幅を足す', () => {
    expect(textWidth('Claude Code')).toBe(5.5);
    expect(textWidth('字幕を作る')).toBe(5);
    expect(textWidth('')).toBe(0);
  });
});
