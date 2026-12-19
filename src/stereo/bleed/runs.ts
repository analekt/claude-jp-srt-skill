/**
 * 第1段で残した単語の連なり（続けて残した単語。落とした単語で切れる）と、時刻つきの字。
 */
import type { Token } from './types.js';

/** 時刻つきの1字。t は単語の時間を字数で均等に割った、その字の中心 */
export interface TimedNormChar {
  readonly c: string;
  readonly t: number;
  readonly tok: number;
}

/** 単語の字（照合用）と、その時刻 */
export function tokenChars(tok: Token): TimedNormChar[] {
  const chars = tok.norm;
  const dur = tok.end - tok.start;
  return chars.map((c, k) => ({ c, t: tok.start + (dur * (k + 0.5)) / chars.length, tok: tok.i }));
}

export const charCount = (tok: Token): number => tok.norm.length;

export interface KeptRun {
  readonly id: number;
  readonly toks: readonly number[];
  /** 連なりの字数 */
  readonly chars: number;
}

export interface KeptRuns {
  readonly runs: readonly KeptRun[];
  /** 行ごとの連なりの番号（残さない行は null） */
  readonly runOf: readonly (number | null)[];
  /** 行ごとの連なりの字数（残さない行は 0） */
  readonly lenOf: readonly number[];
}

/** keep が真の行が続く範囲ごとの、行番号の並び */
function groupKept<R>(rows: readonly R[], keep: (row: R) => boolean): number[][] {
  const groups: number[][] = [];
  let cur: number[] | null = null;
  rows.forEach((row, k) => {
    if (!keep(row)) {
      cur = null;
      return;
    }
    if (cur === null) {
      cur = [];
      groups.push(cur);
    }
    cur.push(k);
  });
  return groups;
}

/** 残した行の連なり。k 番目の行は k 番目の単語であること */
export function keptRuns<R extends { readonly tok: Token }>(rows: readonly R[], keep: (row: R) => boolean): KeptRuns {
  rows.forEach((r, k) => {
    if (r.tok.i !== k) throw new Error(`keptRuns: row ${k} holds token ${r.tok.i}`);
  });
  const runs = groupKept(rows, keep).map((toks, id) =>
    Object.freeze({ id, toks: Object.freeze(toks), chars: toks.reduce((a, k) => a + charCount(rows[k]!.tok), 0) }));
  const runOf: (number | null)[] = rows.map(() => null);
  const lenOf: number[] = rows.map(() => 0);
  for (const run of runs) {
    for (const k of run.toks) {
      runOf[k] = run.id;
      lenOf[k] = run.chars;
    }
  }
  return Object.freeze({ runs: Object.freeze(runs), runOf: Object.freeze(runOf), lenOf: Object.freeze(lenOf) });
}
