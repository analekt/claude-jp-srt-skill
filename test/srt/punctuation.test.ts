import { describe, expect, it } from 'vitest';
import { applyPunctuation, DEFAULT_PUNCTUATION, spaceLine } from '../../src/srt/punctuation.js';
import type { TimedCue } from '../../src/srt/retime.js';

describe('spaceLine', () => {
  it.each([
    ['題で、これから', '題で これから'],
    ['でした。次は、まず', 'でした 次は まず'],
    ['けれども、', 'けれども'],
    ['思います。', '思います'],
    ['、あ', 'あ'],
    ['あ、、い', 'あ い'],
    ['「かささぎの」と、', '「かささぎの」と'],
    ['Claude Code、です', 'Claude Code です'],
  ])('「%s」→「%s」', (line, expected) => {
    expect(spaceLine(line)).toBe(expected);
  });

  it.each([
    ['D.H.ローエンスを読む'],
    ['1.5秒, 2秒'],
    ['本当？はい！'],
  ])('「、」「。」のほかは触らない：%s', (line) => {
    expect(spaceLine(line)).toBe(line);
  });
});

describe('applyPunctuation', () => {
  const cues: readonly TimedCue[] = [
    { s: 1, e: 2, lines: ['劇の魅力という題で、', 'これから、お話します。'] },
    { s: 3, e: 4, lines: ['。'] },
    { s: 5, e: 6, lines: ['はい、', '、'] },
  ];

  it('space：句読点を半角スペースにし、行頭・行末では消す。空になった行と字幕は書かない', () => {
    expect(applyPunctuation(cues, 'space')).toEqual([
      { s: 1, e: 2, lines: ['劇の魅力という題で', 'これから お話します'] },
      { s: 5, e: 6, lines: ['はい'] },
    ]);
  });

  it('keep：そのまま返す', () => {
    expect(applyPunctuation(cues, 'keep')).toEqual(cues);
  });

  it('元の字幕は書き換えない', () => {
    const before = structuredClone(cues);
    applyPunctuation(cues, 'space');
    expect(cues).toEqual(before);
  });

  it('既定は space', () => {
    expect(DEFAULT_PUNCTUATION).toBe('space');
  });
});
