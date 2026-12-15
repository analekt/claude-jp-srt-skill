/**
 * 本文の各文字に時刻を付ける（cohere2words.py の align_times）。
 * 最初の対応にも、修正を当てた文の付け直しにも、この1つの関数を使う。
 * - 一致した文字：元の時刻をそのまま使う
 * - 置き換わった文字：元の文字の時間幅を、新しい文字に均等に割り振る
 * - 本文にだけある文字：最後の閉じる記号までは直前の文字の後ろ、それより後ろは直後の文字の前に置く
 */
import { getOpcodes, matchingBlocks, type Match, type Opcode } from './difflib.js';
import { codePoints, isPySpace, pyMax, pySum } from './py.js';
import type { TimedChar } from './transcript.js';

/** [開始, 終了] */
export type Span = readonly [number, number];

/** 閉じる記号（この後ろでは文を切らない。足した文字の置き場所の目安） */
export const CLOSE = new Set('、。，．,.!?！？…‥」』）)】〕〉》］]｝}：；:;');
const DUR_PUNCT = 0.05;
const DUR_CHAR = 0.15;

function charDur(c: string): number {
  return CLOSE.has(c) || isPySpace(c) ? DUR_PUNCT : DUR_CHAR;
}

/** 置き場所を決める区切り：この位置より前は直前の文字の後ろ、後ろは直後の文字の前 */
function cutOf(run: readonly string[], prevEnd: number | null, nextStart: number | null): number {
  if (prevEnd === null) return 0;
  if (nextStart === null) return run.length;
  let cut = 0;
  run.forEach((c, k) => {
    if (CLOSE.has(c)) cut = k + 1;
  });
  return cut;
}

/** 前後の間（足りなければ縮める）。直前の文字だけがあるときは縮めない */
function roomOf(prevEnd: number | null, nextStart: number | null): number | null {
  if (prevEnd !== null && nextStart !== null) return pyMax(nextStart - prevEnd, 0.0);
  if (prevEnd === null && nextStart !== null) return pyMax(nextStart, 0.0);
  return null;
}

/** 参照にない文字の並び run に時刻を置く（_place_run） */
export function placeRun(run: readonly string[], prevEnd0: number | null, nextStart: number | null): Span[] {
  const prevEnd = prevEnd0 === null && nextStart === null ? 0.0 : prevEnd0;
  const cut = cutOf(run, prevEnd, nextStart);
  let dur = run.map(charDur);
  let a = pySum(dur.slice(0, cut));
  let b = pySum(dur.slice(cut));
  const room = roomOf(prevEnd, nextStart);
  if (room !== null && a + b > room) {
    const f = a + b ? room / (a + b) : 0.0;
    dur = dur.map((d) => d * f);
    [a, b] = [a * f, b * f];
  }
  const out: Span[] = [];
  let t = prevEnd ?? 0;
  for (let k = 0; k < cut; k++) {
    out.push([t, t + dur[k]!]);
    t += dur[k]!;
  }
  if (cut < run.length) {
    t = (nextStart !== null ? nextStart : t + b) - b;
    for (let k = cut; k < run.length; k++) {
      out.push([t, t + dur[k]!]);
      t += dur[k]!;
    }
  }
  return out;
}

/** 一致と置き換えの時刻を入れる。本文にだけある並びは [i1, i2) として返す */
function fillMatched(times: (Span | null)[], ref: readonly TimedChar[], ops: readonly Opcode[]): [number, number][] {
  const inserts: [number, number][] = [];
  for (const [tag, i1, i2, j1, j2] of ops) {
    if (tag === 'equal') {
      for (let k = 0; k < i2 - i1; k++) times[i1 + k] = [ref[j1 + k]![1], ref[j1 + k]![2]];
    } else if (tag === 'replace') {
      const s = ref[j1]![1];
      const e = ref[j2 - 1]![2];
      const m = i2 - i1;
      for (let k = 0; k < m; k++) times[i1 + k] = [s + ((e - s) * k) / m, s + ((e - s) * (k + 1)) / m];
    } else if (tag === 'delete') {
      inserts.push([i1, i2]);
    }
  }
  return inserts;
}

/** text の各文字に [開始, 終了] を付ける。ref は [文字, 開始, 終了] の並び（時刻の順） */
export function alignTimes(text: string, ref: readonly TimedChar[]): Span[] {
  const chars = codePoints(text);
  if (chars.length === 0) return [];
  if (ref.length === 0) return chars.map((_, k) => [k * DUR_CHAR, (k + 1) * DUR_CHAR] as const);
  const times: (Span | null)[] = chars.map(() => null);
  const inserts = fillMatched(times, ref, getOpcodes(chars, ref.map((r) => r[0])));
  for (const [i1, i2] of inserts) {
    const prev = i1 > 0 ? times[i1 - 1] : null;
    const next = i2 < chars.length ? times[i2] : null;
    const spans = placeRun(chars.slice(i1, i2), prev ? prev[1] : null, next ? next[0] : null);
    spans.forEach((sp, k) => {
      times[i1 + k] = sp;
    });
  }
  return times as Span[];
}

function blocksRatio(blocks: readonly Match[], textLength: number): number {
  return blocks.reduce((n, m) => n + m[2], 0) / Math.max(textLength, 1);
}

/** 本文のうち、単語の行と一致した文字の割合（convert の報告用） */
export function matchRatio(text: string, ref: readonly TimedChar[]): number {
  const chars = codePoints(text);
  return blocksRatio(matchingBlocks(chars, ref.map((r) => r[0])), chars.length);
}
