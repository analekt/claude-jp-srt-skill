import { describe, expect, it } from 'vitest';
import {
  codePoints,
  formatFixed,
  formatG,
  isPySpace,
  pyRound,
  pyStrip,
  pySum,
  roundHalfEven,
} from '../../src/srt/py.js';
import { golden } from './golden.js';

interface PyFixture {
  readonly sum: { xs: number[]; out: number }[];
  readonly round3: { x: number; out: number }[];
  readonly round0: { x: number; out: number }[];
  readonly fixed: { x: number; nd: number; out: string }[];
  readonly g: { x: number; out: string }[];
  readonly spaces: number[];
}

const py = golden<PyFixture>('py.json');

describe('pySum（Python 3.12以降の sum()）', () => {
  it('補正つきの足し算で、Python と同じ値になる', () => {
    for (const c of py.sum) expect(pySum(c.xs), JSON.stringify(c.xs)).toBe(c.out);
  });

  it('空なら 0', () => {
    expect(pySum([])).toBe(0);
  });
});

describe('丸め', () => {
  it('pyRound(x, 3) は Python の round(x, 3) と同じ（ちょうど半分は偶数へ）', () => {
    for (const c of py.round3) expect(pyRound(c.x, 3), String(c.x)).toBe(c.out);
  });

  it('roundHalfEven(x) は Python の round(x) と同じ', () => {
    for (const c of py.round0) expect(roundHalfEven(c.x), String(c.x)).toBe(c.out);
  });

  it('formatFixed は Python の f"{x:.Nf}" と同じ文字列になる', () => {
    for (const c of py.fixed) expect(formatFixed(c.x, c.nd), `${c.x} ${c.nd}`).toBe(c.out);
  });

  it('formatG は Python の f"{x:g}" と同じ（字幕の字数の表示）', () => {
    for (const c of py.g) expect(formatG(c.x), String(c.x)).toBe(c.out);
  });
});

describe('文字', () => {
  it('isPySpace は Python の str.isspace() と全コードポイントで一致する', () => {
    const spaces = new Set(py.spaces);
    const wrong: number[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (isPySpace(String.fromCodePoint(cp)) !== spaces.has(cp)) wrong.push(cp);
    }
    expect(wrong).toEqual([]);
  });

  it('pyStrip は Python の空白の定義で前後を削る', () => {
    expect(pyStrip('　 あ い\x85\t')).toBe('あ い');
    expect(pyStrip('﻿あ')).toBe('﻿あ');
    expect(pyStrip('   ')).toBe('');
  });

  it('codePoints は UTF-16 の2単位の文字も1字に数える', () => {
    expect(codePoints('a𠮟b')).toEqual(['a', '𠮟', 'b']);
  });
});
