import { describe, expect, it } from 'vitest';
import { alignTimes, matchRatio, placeRun } from '../../src/srt/align.js';
import { codePoints } from '../../src/srt/py.js';
import { formatClock, segChars, splitSentences, toSegment } from '../../src/srt/sentences.js';
import { normalizeText, parseRaw } from '../../src/srt/transcript.js';
import { golden, type PyChar, type PySegment } from './golden.js';

interface AlignFixture {
  readonly normalize: { s: string; out: string }[];
  readonly parseRaw: { raw: string; text: string; ref: PyChar[] }[];
  readonly align: { text: string; ref: PyChar[]; times: [number, number][]; ratio: number }[];
  readonly placeRun: { run: string; prevEnd: number | null; nextStart: number | null; spans: [number, number][] }[];
  readonly sentences: {
    text: string;
    times: [number, number][];
    gap: number;
    sentences: PyChar[][];
    segments: PySegment[];
    segChars: PyChar[][];
  }[];
}

const fx = golden<AlignFixture>('align.json');

describe('normalizeText', () => {
  it('英数字に挟まれた空白だけを1つ残す（Python と同じ）', () => {
    for (const c of fx.normalize) expect(normalizeText(c.s), JSON.stringify(c.s)).toBe(c.out);
  });
});

describe('parseRaw', () => {
  it('本文と、単語の行の1字ごとの時刻を取り出す（Python と同じ）', () => {
    for (const c of fx.parseRaw) {
      expect(parseRaw(c.raw), JSON.stringify(c.raw.slice(0, 60))).toEqual({ text: c.text, ref: c.ref });
    }
  });

  it('時刻が数として読めない単語の行は、理由を添えて止める', () => {
    expect(() => parseRaw('本文\n[1.2.3 - 4.0] あ\n')).toThrow(/時刻/);
  });
});

describe('placeRun（参照にない文字の置き場所）', () => {
  it('前後の間が狭く時間を縮めるときも、Python と同じ時刻になる', () => {
    for (const c of fx.placeRun) {
      expect(placeRun(codePoints(c.run), c.prevEnd, c.nextStart), JSON.stringify(c)).toEqual(c.spans);
    }
  });
});

describe('alignTimes', () => {
  it('本文の各文字に Python と同じ時刻を付ける', () => {
    for (const c of fx.align) expect(alignTimes(c.text, c.ref), c.text).toEqual(c.times);
  });

  it('matchRatio は Python と同じ一致率を返す', () => {
    for (const c of fx.align) expect(matchRatio(c.text, c.ref), c.text).toBe(c.ratio);
  });
});

describe('文への区切り', () => {
  it('splitSentences・toSegment・segChars が Python と同じ結果になる', () => {
    for (const c of fx.sentences) {
      const sents = splitSentences(c.text, c.times, c.gap);
      expect(sents, c.text).toEqual(c.sentences);
      const segs = sents.map((ch, i) => toSegment(ch, i + 1));
      expect(segs, c.text).toEqual(c.segments);
      expect(segs.map(segChars), c.text).toEqual(c.segChars);
    }
  });

  it('空の文字列からは文を作らない', () => {
    expect(() => toSegment([], 1)).toThrow(/空/);
  });
});

describe('formatClock（cohere2words.py の fmt）', () => {
  const cases = golden<{ fmt: { t: number; out: string }[] }>('py.json').fmt;

  it('秒が60.0に繰り上がる場合を除き、Python と同じ表示になる', () => {
    for (const c of cases) {
      if (/:60\.0$/.test(c.out)) continue;
      expect(formatClock(c.t), String(c.t)).toBe(c.out);
    }
  });

  it('秒が60.0に繰り上がるときは分に繰り上げる（試作の「0:00:60.0」を直した）', () => {
    expect(formatClock(59.97)).toBe('0:01:00.0');
    expect(formatClock(3599.96)).toBe('1:00:00.0');
    expect(formatClock(119.96)).toBe('0:02:00.0');
    const carried = cases.filter((c) => /:60\.0$/.test(c.out));
    expect(carried.length).toBeGreaterThan(0);
  });
});
