/**
 * 字幕の1行の幅（jsub.py の cw と width）。全角＝1、半角＝0.5。
 * 全角と数える範囲は wideChars.ts（Python の unicodedata から生成）。
 */
import { WIDE_RANGES } from './wideChars.js';

function isWide(cp: number): boolean {
  let a = 0;
  let b = WIDE_RANGES.length - 1;
  while (a <= b) {
    const mid = (a + b) >> 1;
    const [lo, hi] = WIDE_RANGES[mid]!;
    if (cp < lo) b = mid - 1;
    else if (cp > hi) a = mid + 1;
    else return true;
  }
  return false;
}

/** 1字の幅 */
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  return cp !== undefined && isWide(cp) ? 1.0 : 0.5;
}

/** 文字列の幅。0.5 の倍数なので、単純に足しても Python の sum() と同じ値になる */
export function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}
