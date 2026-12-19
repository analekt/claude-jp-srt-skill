import { describe, expect, it } from 'vitest';
import { speakerTextLines, type Segment } from '../../src/srt/sentences.js';

const seg = (id: number, s: number, e: number, text: string): Segment => ({ id, s, e, text, words: [{ w: text, s, e }] });

describe('speakerTextLines（話者ごとに分けたジョブの get_text の表）', () => {
  it('番号・話者・開始・終了・本文・注の6列。注は「、」でつなぎ、無ければ空', () => {
    const text = speakerTextLines([
      { segment: seg(1, 0.5, 1.9, 'こんにちは。'), speaker: 'L', notes: [] },
      { segment: seg(2, 2.0, 2.4, 'うん'), speaker: 'R', notes: ['かぶり?', 'あいづち?'] },
    ]);
    expect(text).toBe('1\tL\t0:00:00.5\t0:00:01.9\tこんにちは。\t\n2\tR\t0:00:02.0\t0:00:02.4\tうん\tかぶり?、あいづち?\n');
  });

  it('文が無ければ空', () => {
    expect(speakerTextLines([])).toBe('');
  });
});
