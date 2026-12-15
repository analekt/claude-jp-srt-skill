import { describe, expect, it } from 'vitest';
import { checkReport } from '../../src/srt/check.js';
import { breakLines } from '../../src/srt/layout.js';
import { DEFAULT_BUILD_OPTIONS } from '../../src/srt/options.js';
import { charsFromWords, splitLong, type Phrase } from '../../src/srt/phrases.js';
import { retime } from '../../src/srt/retime.js';
import { readSrt } from '../../src/srt/srtFile.js';
import { golden, toOptions, type PyChar, type PyOptions } from './golden.js';

interface JsubFixture {
  readonly charsFromWords: { doc: { segments: { s: number; e: number; text: string; words?: { w: string; s: number; e: number }[] }[] }; blocks: PyChar[][] }[];
  readonly splitLong: { seg: PyChar[]; maxw: number; out: PyChar[][] }[];
  readonly breakLines: { phrases: Phrase[]; opts: PyOptions; out: [number, string[]] | null }[];
  readonly retime: { cues: [number, number, string[]][]; opts: PyOptions; out: { s: number; e: number; lines: string[] }[] }[];
  readonly readSrt: { text: string; cues: { s: number; e: number; lines: string[] }[]; report: string }[];
}

const fx = golden<JsubFixture>('jsub.json');

describe('charsFromWords（jsub.py の chars_from_words）', () => {
  it('単語の時刻を1字ずつに割り、英単語の間の空白を戻す', () => {
    for (const c of fx.charsFromWords) {
      expect(charsFromWords(c.doc.segments), JSON.stringify(c.doc).slice(0, 80)).toEqual(c.blocks);
    }
  });
});

describe('splitLong', () => {
  it('1行に収まらない文節を、禁則を守って割る', () => {
    for (const c of fx.splitLong) expect(splitLong(c.seg, c.maxw)).toEqual(c.out);
  });

  it('1字も入らない幅では止める（無限ループにしない）', () => {
    expect(() => splitLong([['あ', 0, 1]], 0.5)).toThrow(/幅/);
  });
});

describe('breakLines', () => {
  it('1枚の中の改行の位置とコストが Python と同じ', () => {
    for (const c of fx.breakLines) {
      const res = breakLines(c.phrases, toOptions(c.opts));
      const got = res === null ? null : [res.cost, res.lines];
      expect(got, c.phrases.map((p) => p.text).join('|')).toEqual(c.out);
    }
  });
});

describe('retime', () => {
  it('余韻・最短表示・フレームへの吸着が Python と同じ', () => {
    for (const c of fx.retime) {
      const cues = c.cues.map(([s, e, lines]) => ({ s, e, lines }));
      expect(retime(cues, toOptions(c.opts)), JSON.stringify(c.opts)).toEqual(c.out);
    }
  });

  it('入力の字幕を書き換えない', () => {
    const cues = Object.freeze([Object.freeze({ s: 1, e: 1.2, lines: Object.freeze(['あ']) })]);
    expect(() => retime(cues, DEFAULT_BUILD_OPTIONS)).not.toThrow();
  });
});

describe('readSrt と checkReport', () => {
  it('SRT を読み、Python と同じ check の結果を出す', () => {
    for (const c of fx.readSrt) {
      const cues = readSrt(c.text);
      expect(cues).toEqual(c.cues);
      expect(checkReport(cues, DEFAULT_BUILD_OPTIONS).text).toBe(c.report);
    }
  });
});
