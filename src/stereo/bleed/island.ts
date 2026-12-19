/**
 * 島の規則（第1段の写しに対して）。
 * 側 A の短い連なり（longChars 字未満）の字を、側 B の「第1段で直接 own」の単語で、A より長い連なりにあるものの字と、
 * 順序を保って（LCS）対にする。同じ字で、中心時刻の差が ±tol 秒以内なら対。数えるのは、両側で続く minBlock 字以上の
 * かたまりの中の対だけ（連なりが minBlock 字より短ければ、全部の字がそろったときだけ）。
 * 単語の字の share 以上がそろえば、その単語は相手の声の写しとして落とす。長い連なりはここでは触らない。
 */
import type { Side } from '../split.js';
import { BLEED_CONFIG as C, EPS } from './config.js';
import { lcsPairs } from './lcs.js';
import { charCount, tokenChars, type KeptRun, type KeptRuns, type TimedNormChar } from './runs.js';
import type { FirstRow, PerSide } from './types.js';

export interface IslandParams {
  readonly tol: number;
  readonly longChars: number;
  readonly share: number;
  readonly minBlock: number;
}

export const ISLAND_PARAMS: IslandParams = Object.freeze({
  tol: C.islandTolSec,
  longChars: C.islandLongChars,
  share: C.islandMatchShare,
  minBlock: C.islandMinBlock,
});

/** 写しとみなした単語。anchors は対になった相手の単語 */
export interface IslandCopy {
  readonly i: number;
  readonly of: number;
  readonly anchors: readonly number[];
  readonly run: number;
}

export interface IslandSideTally {
  readonly shortRuns: number;
  readonly runsWithCopies: number;
  readonly tokens: number;
  readonly chars: number;
}

export interface IslandResult {
  readonly L: readonly IslandCopy[];
  readonly R: readonly IslandCopy[];
  readonly tally: PerSide<IslandSideTally>;
}

interface Anchor extends TimedNormChar {
  /** B の字全体の中での位置 */
  readonly pos: number;
  /** その単語の連なりの字数 */
  readonly runLen: number;
}

const other = (s: Side): Side => (s === 'L' ? 'R' : 'L');

/** B の直接 own の単語の字（時刻の順。同じ時刻は位置の順） */
function anchorChars(rowsB: readonly FirstRow[], runsB: KeptRuns): Anchor[] {
  const out: Anchor[] = [];
  let pos = 0;
  for (const r of rowsB) {
    for (const ch of tokenChars(r.tok)) {
      if (r.cls === 'own') out.push({ ...ch, pos, runLen: runsB.lenOf[r.tok.i]! });
      pos++;
    }
  }
  return out.sort((a, b) => a.t - b.t || a.pos - b.pos);
}

/** 時刻の順の anchors で、t が lo 以上になる最初の位置 */
function firstAtOrAfter(anchors: readonly Anchor[], lo: number): number {
  let a = 0;
  let b = anchors.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (anchors[mid]!.t < lo) a = mid + 1;
    else b = mid;
  }
  return a;
}

const sameMoment = (tol: number) => (x: TimedNormChar, y: Anchor): boolean => x.c === y.c && Math.abs(x.t - y.t) <= tol + EPS;

/** 連なりの時間 ±tol の中にある、より長い連なりの字との LCS の対 */
function lineUp(chars: readonly TimedNormChar[], runChars: number, anchors: readonly Anchor[], p: IslandParams) {
  const lo = chars[0]!.t - p.tol - EPS;
  const hi = chars[chars.length - 1]!.t + p.tol + EPS;
  const cand: Anchor[] = [];
  for (let k = firstAtOrAfter(anchors, lo); k < anchors.length && anchors[k]!.t <= hi; k++) {
    if (anchors[k]!.runLen > runChars) cand.push(anchors[k]!);
  }
  return { cand, pairs: cand.length ? lcsPairs(chars, cand, sameMoment(p.tol)) : [] };
}

/** 対ごとの、その対が入るかたまり（両側で続く対）の長さ */
function blockLengths(pairs: readonly (readonly [number, number])[], cand: readonly Anchor[]): number[] {
  const ids: number[] = [];
  let id = -1;
  pairs.forEach(([ia, ib], k) => {
    const prev = pairs[k - 1];
    const starts = !prev || ia !== prev[0] + 1 || cand[ib]!.pos !== cand[prev[1]]!.pos + 1;
    if (starts) id += 1;
    ids.push(id);
  });
  const size = new Map<number, number>();
  for (const x of ids) size.set(x, (size.get(x) ?? 0) + 1);
  return ids.map((x) => size.get(x)!);
}

function countedPairs(pairs: [number, number][], cand: readonly Anchor[], nChars: number, minBlock: number): [number, number][] {
  if (nChars < minBlock) return pairs.length === nChars ? pairs : [];
  const len = blockLengths(pairs, cand);
  return pairs.filter((_, k) => len[k]! >= minBlock);
}

/** 1つの短い連なりのうち、写しとみなす単語 */
function runCopies(run: KeptRun, rowsA: readonly FirstRow[], anchors: readonly Anchor[], p: IslandParams): IslandCopy[] {
  const chars = run.toks.flatMap((k) => tokenChars(rowsA[k]!.tok));
  if (chars.length === 0) return [];
  const use = lineUp(chars, run.chars, anchors, p);
  const counted = countedPairs(use.pairs, use.cand, chars.length, p.minBlock);
  return run.toks
    .map((k) => {
      const mine = counted.filter(([ia]) => chars[ia]!.tok === k);
      return { i: k, matched: mine.length, of: charCount(rowsA[k]!.tok), anchors: [...new Set(mine.map(([, ib]) => use.cand[ib]!.tok))] };
    })
    .filter((x) => x.of > 0 && x.matched > 0 && x.matched / x.of >= p.share - EPS)
    .map((x) => Object.freeze({ i: x.i, of: x.of, anchors: x.anchors, run: run.id }));
}

function sideCopies(side: Side, first: PerSide<readonly FirstRow[]>, runs: PerSide<KeptRuns>, p: IslandParams): IslandCopy[] {
  const B = other(side);
  const anchors = anchorChars(first[B], runs[B]);
  return runs[side].runs
    .filter((run) => run.chars > 0 && run.chars < p.longChars)
    .flatMap((run) => runCopies(run, first[side], anchors, p));
}

function sideTally(copies: readonly IslandCopy[], runsSide: KeptRuns, p: IslandParams): IslandSideTally {
  return {
    shortRuns: runsSide.runs.filter((r) => r.chars > 0 && r.chars < p.longChars).length,
    runsWithCopies: new Set(copies.map((x) => x.run)).size,
    tokens: copies.length,
    chars: copies.reduce((a, x) => a + x.of, 0),
  };
}

/** first は第1段の行、runs はその残した連なり */
export function islandRule(first: PerSide<readonly FirstRow[]>, runs: PerSide<KeptRuns>, p: IslandParams = ISLAND_PARAMS): IslandResult {
  const L = Object.freeze(sideCopies('L', first, runs, p));
  const R = Object.freeze(sideCopies('R', first, runs, p));
  return Object.freeze({ L, R, tally: { L: sideTally(L, runs.L, p), R: sideTally(R, runs.R, p) } });
}
