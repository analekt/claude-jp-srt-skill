import { describe, expect, it } from 'vitest';
import { applyCorrections, correctionReport } from '../../src/srt/corrections.js';
import type { Segment } from '../../src/srt/sentences.js';
import { convertRaw } from '../../src/srt/convert.js';
import { golden, type PyDoc } from './golden.js';

interface ApplyCase {
  readonly name: string;
  readonly doc: PyDoc;
  readonly corrections: {
    corrections: { id: number; before: string; after: string; note?: string }[];
    review: { id: number; text: string; note?: string }[];
  };
  readonly fixed: PyDoc;
  readonly report: string;
}

const cases = golden<ApplyCase[]>('apply.json');

describe('applyCorrections（cohere2words.py の apply）', () => {
  it('直した文に Python と同じ時刻を付け直す', () => {
    for (const c of cases) {
      const res = applyCorrections(c.doc.segments, c.corrections.corrections);
      expect(res.segments, c.name).toEqual(c.fixed.segments);
    }
  });

  it('修正一覧が Python と同じ Markdown になる', () => {
    for (const c of cases) {
      const res = applyCorrections(c.doc.segments, c.corrections.corrections);
      const md = correctionReport({
        name: c.name,
        segments: res.segments,
        applied: res.applied,
        rejected: res.rejected,
        review: c.corrections.review,
      });
      expect(md, c.name).toBe(c.report);
    }
  });

  it('元の文の配列を書き換えない', () => {
    const c = cases[0]!;
    const before = JSON.stringify(c.doc.segments);
    applyCorrections(c.doc.segments, c.corrections.corrections);
    expect(JSON.stringify(c.doc.segments)).toBe(before);
  });
});

describe('試作から変えたところ', () => {
  const segments: readonly Segment[] = convertRaw(
    'えー。字幕です。\n[0.00 - 0.30] えー\n[1.00 - 1.40] 字幕\n[1.40 - 1.80] です\n',
  ).segments;

  it('文が空になる修正は当てずに返す（試作では止まっていた）', () => {
    const res = applyCorrections(segments, [{ id: 1, before: 'えー。', after: '' }]);
    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([{ id: 1, before: 'えー。', after: '', reason: '直すと文が空になる' }]);
    expect(res.segments).toEqual(segments);
  });

  it('空白だけになる修正も、文が空になるものとして返す', () => {
    const res = applyCorrections(segments, [{ id: 2, before: '字幕です。', after: ' 　' }]);
    expect(res.rejected[0]?.reason).toBe('直すと文が空になる');
  });

  it('修正後の文字列が無ければ、試作と同じく空の文字列として扱う（その部分を消す）', () => {
    const res = applyCorrections(segments, [{ id: 2, before: '字幕' }]);
    expect(res.applied).toEqual([{ id: 2, before: '字幕' }]);
    expect(res.segments[1]?.text).toBe('です。');
  });

  it('修正前の文字列が無ければ、試作と同じく「見つからない」として返す', () => {
    const res = applyCorrections(segments, [{ id: 2, after: 'x' }]);
    expect(res.rejected).toEqual([{ id: 2, after: 'x', reason: '修正前の文字列が見つからない' }]);
  });

  it('修正一覧では、無い文字列を空欄にする', () => {
    const res = applyCorrections(segments, [{ id: 2, before: '字幕' }]);
    const md = correctionReport({ name: 'x', review: [], ...res });
    expect(md).toContain('| 2 | 字幕 |  |  |');
  });

  it('同じ文への後の修正は、前の修正を当てた文に対して確かめる', () => {
    const res = applyCorrections(segments, [
      { id: 2, before: '字幕', after: '字幕の文' },
      { id: 2, before: '字幕の文', after: '字幕' },
    ]);
    expect(res.applied).toHaveLength(2);
    expect(res.segments[1]?.text).toBe('字幕です。');
  });
});
