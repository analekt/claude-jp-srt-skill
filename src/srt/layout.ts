/**
 * 文節の並び → 字幕の1枚ずつ（jsub.py の break_lines・segment・segment_block）。
 * 1枚の中の改行は全探索、1枚ずつの切り分けは動的計画法。コストと同点の扱いは jsub と同じ。
 */
import type { BuildOptions } from './options.js';
import type { BreakKind, Phrase } from './phrases.js';

/** 改行の位置のコスト（1枚の中） */
const BRK_LINE_COST: Record<BreakKind, number> = { hard: 0, sent: 0, seg: 0.5, pause: 0.5, comma: 0.5, none: 2.0, glue: 6.0 };
/** 字幕の切れ目のコスト */
const END_COST: Record<BreakKind, number> = { hard: 0, sent: 0, seg: 1, pause: 1, comma: 2, none: 6, glue: 12 };
/** 1枚の中に文末や間をまたぐコスト */
const INNER_COST: Partial<Record<BreakKind, number>> = { sent: 4.0, seg: 3.0, pause: 1.5 };
const BOUNDED: ReadonlySet<BreakKind> = new Set(['hard', 'sent', 'seg']);

export interface LineBreak {
  readonly cost: number;
  readonly lines: readonly string[];
}

/** 区切りの前の字幕（タイミング調整の前） */
export interface RawCue {
  readonly s: number;
  readonly e: number;
  readonly lines: readonly string[];
}

/** itertools.combinations(range(1, n), r) と同じ順（辞書順）の組 */
function* combinations(n: number, r: number): Generator<readonly number[]> {
  const pool = n - 1;
  if (r > pool) return;
  const idx = Array.from({ length: r }, (_, k) => k);
  yield idx.map((k) => k + 1);
  for (;;) {
    let i = r - 1;
    while (i >= 0 && idx[i] === i + pool - r) i--;
    if (i < 0) return;
    idx[i]!++;
    for (let j = i + 1; j < r; j++) idx[j] = idx[j - 1]! + 1;
    yield idx.map((k) => k + 1);
  }
}

function widthOf(ph: readonly Phrase[], a: number, b: number): number {
  let w = 0;
  for (let x = a; x < b; x++) w += ph[x]!.w;
  return w;
}

function textOf(ph: readonly Phrase[], a: number, b: number): string {
  return ph
    .slice(a, b)
    .map((p) => p.text)
    .join('');
}

/** 文節の並びを最大 o.lines 行・各行 o.width 以内に割る。割れなければ null */
export function breakLines(ph: readonly Phrase[], o: BuildOptions): LineBreak | null {
  const n = ph.length;
  if (widthOf(ph, 0, n) <= o.width) return { cost: 0.0, lines: [textOf(ph, 0, n)] };
  let best: LineBreak | null = null;
  for (let k = 2; k <= o.lines; k++) {
    for (const cuts of combinations(n, k - 1)) {
      const b = [0, ...cuts, n];
      const ws = Array.from({ length: k }, (_, x) => widthOf(ph, b[x]!, b[x + 1]!));
      if (Math.max(...ws) > o.width) continue;
      let c = cuts.reduce((acc, x) => acc + BRK_LINE_COST[ph[x - 1]!.brk], 0);
      c += (Math.max(...ws) - Math.min(...ws)) * 0.15 + (k - 2) * 1.5;
      if (best === null || c < best.cost) {
        best = { cost: c, lines: Array.from({ length: k }, (_, x) => textOf(ph, b[x]!, b[x + 1]!)) };
      }
    }
  }
  return best;
}

interface Best {
  readonly cost: number;
  /** この位置に至る1つ前の位置と、その間の字幕 */
  readonly from: number;
  readonly cue: RawCue | null;
}

interface CueSpan {
  /** 字幕の頭の文節の位置（この字幕は ph[j:i]） */
  readonly j: number;
  readonly i: number;
  /** ph[j:i] の幅 */
  readonly w: number;
  /** 1枚の中に文末や間をまたぐコスト */
  readonly inner: number;
}

/** ph[j:i] を1枚にしたときの、そこまでの合計コストと行（1枚にできなければ null） */
function cueCost(ph: readonly Phrase[], span: CueSpan, base: number, o: BuildOptions): LineBreak | null {
  const { j, i, w, inner } = span;
  const lb = breakLines(ph.slice(j, i), o);
  if (lb === null) return null;
  const n = ph.length;
  let c = base + 1.0 + END_COST[ph[i - 1]!.brk] * (i < n ? 1 : 0) + inner + lb.cost;
  const prevBrk: BreakKind = j ? ph[j - 1]!.brk : 'hard';
  const bounded = BOUNDED.has(prevBrk) && (i === n || BOUNDED.has(ph[i - 1]!.brk));
  if (w < o.minChars && !bounded) c += 3.0;
  return { cost: c, lines: lb.lines };
}

/** 1つのかたまり（必ず切る間で区切ったもの）を、コストが最小になるように切り分ける */
export function segmentBlock(ph: readonly Phrase[], o: BuildOptions): RawCue[] {
  const n = ph.length;
  const cap = o.width * o.lines;
  const best: Best[] = [{ cost: 0.0, from: -1, cue: null }];
  for (let i = 1; i <= n; i++) {
    let cur: Best = { cost: Infinity, from: -1, cue: null };
    let w = 0.0;
    let inner = 0.0;
    for (let j = i - 1; j >= 0; j--) {
      w += ph[j]!.w;
      if (w > cap) break;
      if (j < i - 1) inner += INNER_COST[ph[j]!.brk] ?? 0;
      if (ph[i - 1]!.e - ph[j]!.s > o.maxDur && j < i - 1) break;
      if (!Number.isFinite(best[j]!.cost)) continue;
      const cc = cueCost(ph, { j, i, w, inner }, best[j]!.cost, o);
      if (cc === null) continue;
      if (cc.cost < cur.cost) cur = { cost: cc.cost, from: j, cue: { s: ph[j]!.s, e: ph[i - 1]!.e, lines: cc.lines } };
    }
    best.push(cur);
  }
  return pathTo(best, n);
}

/** 後ろからたどって、字幕の並びに戻す。たどれなければ空 */
function pathTo(best: readonly Best[], n: number): RawCue[] {
  if (!Number.isFinite(best[n]!.cost)) return [];
  const out: RawCue[] = [];
  for (let i = n; i > 0; i = best[i]!.from) out.push(best[i]!.cue!);
  return out.reverse();
}

/** 必ず切る間（hard）ごとに分けてから、それぞれを切り分ける */
export function segment(phs: readonly Phrase[], o: BuildOptions): RawCue[] {
  const cues: RawCue[] = [];
  let start = 0;
  phs.forEach((p, i) => {
    if (p.brk === 'hard' || i === phs.length - 1) {
      cues.push(...segmentBlock(phs.slice(start, i + 1), o));
      start = i + 1;
    }
  });
  return cues;
}
