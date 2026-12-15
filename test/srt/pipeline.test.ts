import { describe, expect, it } from 'vitest';
import { buildSrt } from '../../src/srt/build.js';
import { checkReport } from '../../src/srt/check.js';
import { segment } from '../../src/srt/layout.js';
import { buildPhrases, charsFromWords } from '../../src/srt/phrases.js';
import { applyPunctuation } from '../../src/srt/punctuation.js';
import { retime } from '../../src/srt/retime.js';
import { readSrt, writeSrt } from '../../src/srt/srtFile.js';
import { golden, toOptions, type PyDoc, type PyOptions } from './golden.js';

interface PipelineCase {
  readonly doc: PyDoc;
  readonly opts: PyOptions;
  readonly phrases: { text: string; s: number; e: number; w: number; brk: string }[];
  readonly cues: [number, number, string[]][];
  readonly timed: { s: number; e: number; lines: string[] }[];
  readonly srt: string;
  readonly buildReport: string;
  readonly checkReport: string;
}

const cases = golden<PipelineCase[]>('pipeline.json');

describe('字幕の組み立て（jsub.py の build と check）', () => {
  it.each(cases.map((c, i) => [i, c] as const))('合成した文章 %i で、各段階が Python と同じ', (_i, c) => {
    const o = toOptions(c.opts);
    const phrases = buildPhrases(charsFromWords(c.doc.segments), o);
    expect(phrases).toEqual(c.phrases);
    const cues = segment(phrases, o);
    expect(cues.map((q) => [q.s, q.e, q.lines])).toEqual(c.cues);
    const timed = retime(cues, o);
    expect(timed).toEqual(c.timed);
    const srt = writeSrt(timed);
    expect(srt).toBe(c.srt);
    expect(checkReport(timed, o).text).toBe(c.buildReport);
    expect(checkReport(readSrt(srt), o).text).toBe(c.checkReport);
  });

  it.each([
    [{ lines: 0 }, '字幕の行数は1以上の整数にしてください: 0'],
    [{ lines: 1.5 }, '字幕の行数は1以上の整数にしてください: 1.5'],
    [{ width: 0.5 }, '1行の字数は1以上にしてください: 0.5'],
    [{ width: Number.NaN }, '1行の字数は1以上にしてください: NaN'],
    [{ fps: 0 }, 'フレームレートは0より大きい数にしてください: 0'],
    [{ punctuation: 'drop' as never }, '句読点の扱いは space か keep にしてください: drop'],
  ])('字幕を組めない設定 %o は、字幕を作らずに止める', (bad, message) => {
    const c = cases[0]!;
    expect(() => buildSrt(c.doc.segments, { ...toOptions(c.opts), ...bad })).toThrow(message);
  });

  it('句読点を含む合成した文章がある（次の試験の前提）', () => {
    expect(cases.some((c) => /[、。]/.test(c.srt))).toBe(true);
  });

  it.each(cases.map((c, i) => [i, c] as const))(
    '合成した文章 %i：punctuation が space なら、keep と同じ時刻のまま、句読点だけを半角スペースにする',
    (_i, c) => {
      const o = toOptions(c.opts);
      const keep = readSrt(buildSrt(c.doc.segments, o).srt);
      const spaced = buildSrt(c.doc.segments, { ...o, punctuation: 'space' });
      expect(spaced.srt).not.toMatch(/[、。]/);
      const cues = readSrt(spaced.srt);
      expect(cues).toEqual(applyPunctuation(keep, 'space'));
      expect(spaced.cueCount).toBe(cues.length);
      expect(cues.flatMap((q) => q.lines).filter((l) => l.startsWith(' ') || l.endsWith(' '))).toEqual([]);
      expect(spaced.check.text).toBe(checkReport(cues, o).text);
    },
  );

  it('buildSrt は SRT と、書き出した SRT を読み直した check の結果を返す', () => {
    const c = cases[0]!;
    const res = buildSrt(c.doc.segments, toOptions(c.opts));
    expect(res.srt).toBe(c.srt);
    expect(res.cueCount).toBe(c.timed.length);
    expect(res.check.text).toBe(c.checkReport);
  });
});
