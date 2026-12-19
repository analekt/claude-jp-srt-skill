import { describe, expect, it } from 'vitest';
import { attribute, BLEED_RULE_VERSION, CalibrationError, type Levels } from '../../../src/stereo/bleed/attribute.js';
import { calibrate } from '../../../src/stereo/bleed/calibrate.js';
import { lcsPairs } from '../../../src/stereo/bleed/lcs.js';
import { normChars, parseTokens } from '../../../src/stereo/bleed/tokens.js';
import { loadFixture } from './fixtures.js';

/** 毎フレーム同じ L−R の差を、交互に繰り返した音量（d が1つなら山は1つ） */
function flatLevels(diffs: readonly number[], n = 2000): Levels {
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    const d = diffs[Math.floor(f / 40) % diffs.length]!;
    L[f] = d >= 0 ? -20 : -20 + d;
    R[f] = d >= 0 ? -20 - d : -20;
  }
  return { L, R, frameSec: 0.01, n };
}

describe('parseTokens', () => {
  it('reads the word lines in order, keeping each line byte for byte', () => {
    const raw = '本文。\r\n[    0.10 -     0.30] あの\n[    0.30 -     0.20] ね\r[ 1 - 2]\n# コメント\n';
    const toks = parseTokens(raw);
    expect(toks.map((t) => [t.i, t.start, t.end, t.text])).toEqual([[0, 0.1, 0.3, 'あの'], [1, 0.3, 0.3, 'ね'], [2, 1, 2, '']]);
    expect(toks[0]!.line).toBe('[    0.10 -     0.30] あの');
  });

  it('allows a transcript without word lines (a side with no speech)', () => {
    expect(parseTokens('')).toEqual([]);
    expect(parseTokens('本文だけ\n')).toEqual([]);
  });

  it('refuses a time it cannot read as a number', () => {
    expect(() => parseTokens('[ 1.2.3 - 2.0] あ\n')).toThrow(/数として読めません/);
  });

  it('normalises chars for matching (NFKC, lower case, no punctuation or spaces)', () => {
    expect(normChars('ＡＢ、c d！ｶ')).toEqual(['a', 'b', 'c', 'd', 'カ']);
    expect(normChars('、。')).toEqual([]);
  });
});

describe('calibrate', () => {
  it('fails with CalibrationError when the L-R distribution has a single hump', () => {
    expect(() => calibrate(flatLevels([16]))).toThrow(CalibrationError);
  });

  it('fails with CalibrationError when a hump has no outer half', () => {
    expect(() => calibrate(flatLevels([16, -16]))).toThrow(/empty outer half/);
  });

  it('reports warnings and thresholds per side', () => {
    const c = calibrate(loadFixture('random-40').levels);
    expect(c.warnings).toEqual(['L: bleed threshold >= MID']);
    expect(c.sides.L.own).toBe(c.sides.L.midX + 3);
  });
});

describe('lcsPairs', () => {
  it('pairs the longest common subsequence in order', () => {
    expect(lcsPairs([...'abcbd'], [...'bdcb'], (x, y) => x === y)).toEqual([[1, 0], [2, 2], [3, 3]]);
    expect(lcsPairs([], [...'ab'], (x, y) => x === y)).toEqual([]);
  });
});

describe('attribute', () => {
  const fx = loadFixture('cross-match');

  it('names the rule version', () => {
    expect(BLEED_RULE_VERSION).toBe('filter-final-2026-12-18');
  });

  it('accepts a side without words: nothing is matched against it', () => {
    const res = attribute(fx.rawL, '', fx.levels);
    expect(res.sides.R.rows).toEqual([]);
    expect(res.sides.R.kept.size).toBe(0);
    expect(res.tally.crossMatch.pairs).toBe(0);
    expect(res.sides.L.rows.every((r) => r.reason !== 'xmatch_drop')).toBe(true);
    expect(res.sides.L.rows.length).toBe(fx.expected.L.length);
  });

  it('accepts two sides without words', () => {
    const res = attribute('', '本文だけ\n', fx.levels);
    expect(res.sides.L.rows).toEqual([]);
    expect(res.sides.R.rows).toEqual([]);
  });

  it('throws CalibrationError when the two speakers cannot be told apart', () => {
    expect(() => attribute(fx.rawL, fx.rawR, flatLevels([16]))).toThrow(CalibrationError);
  });

  it('refuses broken levels', () => {
    const lv = fx.levels;
    expect(() => attribute('', '', { ...lv, n: 0 })).toThrow(/フレームの数/);
    expect(() => attribute('', '', { ...lv, frameSec: 0 })).toThrow(/フレームの長さ/);
    expect(() => attribute('', '', { ...lv, n: lv.n + 1 })).toThrow(/足りません/);
  });

  it('does not change its inputs', () => {
    const before = Float64Array.from(fx.levels.L);
    attribute(fx.rawL, fx.rawR, fx.levels);
    expect(fx.levels.L).toEqual(before);
  });
});
