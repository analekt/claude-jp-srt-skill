/**
 * 時刻つきの文字の n-gram。残した単語の連なりの中だけで作る（落とした単語で切れる）。
 */
import { tokenChars, type TimedNormChar } from './runs.js';
import type { Token } from './types.js';

export interface Gram {
  readonly g: string;
  /** n 字の時刻の平均 */
  readonly t: number;
  /** n 字が属する単語（出てくる順、重複なし） */
  readonly toks: readonly number[];
}

/** 平均。足す順は前から（参照実装と同じ丸めにする） */
const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

function gramsOfRun(run: readonly TimedNormChar[], n: number, out: Gram[]): void {
  for (let k = 0; k + n <= run.length; k++) {
    const part = run.slice(k, k + n);
    out.push(Object.freeze({ g: part.map((p) => p.c).join(''), t: mean(part.map((p) => p.t)), toks: [...new Set(part.map((p) => p.tok))] }));
  }
}

/** keep(tok) が真の単語の連なりごとの n-gram */
export function buildNgrams(tokens: readonly Token[], keep: (tok: Token) => boolean, n: number): Gram[] {
  const out: Gram[] = [];
  let run: TimedNormChar[] = [];
  for (const tok of tokens) {
    if (!keep(tok)) {
      gramsOfRun(run, n, out);
      run = [];
      continue;
    }
    run.push(...tokenChars(tok));
  }
  gramsOfRun(run, n, out);
  return out;
}

/** n-gram の文字列 → 出てくるもの（時刻の順。同じ時刻は出てきた順） */
export function indexNgrams(grams: readonly Gram[]): Map<string, Gram[]> {
  const idx = new Map<string, Gram[]>();
  for (const gr of grams) {
    const list = idx.get(gr.g);
    if (list) list.push(gr);
    else idx.set(gr.g, [gr]);
  }
  for (const list of idx.values()) list.sort((a, b) => a.t - b.t);
  return idx;
}

/** idx のうち、gram と同じ文字列で、時刻が ±win 秒以内のもの（ちょうど win も含む。ゆとりは足さない） */
export function matchesWithin(idx: ReadonlyMap<string, readonly Gram[]>, gram: Gram, win: number): Gram[] {
  return (idx.get(gram.g) ?? []).filter((o) => Math.abs(o.t - gram.t) <= win);
}
