/**
 * 移った語を戻す（3文字の照合と島の規則のあとの行に対して、1つの写しとして判定する）。
 * 島（側 S）：残した単語の連なりで 1〜maxChars 字、同じ句の最も近い判定済みの単語（前と後ろ。少なくとも1つ）が
 *   どれもかぶり（第1段の bleed）のもの。S の文字起こしが相手の声から取った文の中の、短い残りかす。
 * 相手（側 O）：島の文字全体が、O の字の中で続けて現れ、どの字も ±windowSec 以内のもの（1字ずつは照合しない）。
 *   - 'duplicate'：相手の単語がどれも残した第1段 own で、長い連なりにある。何もしない（もう O に残っている）
 *   - 'moved'：相手の単語がどれも、そのような own か、前後が own の第1段 bleed で、bleed を少なくとも1つ含み、
 *     戻すと長い連なりになる → 島を落とし、その bleed の単語を戻す
 *   duplicate が moved より先。moved の中では |時刻の差| の合計が小さいもの。
 * 比べる時刻にゆとり（EPS）は足さない。
 */
import type { Side } from '../split.js';
import { SIDES } from '../split.js';
import { BLEED_CONFIG as C, round2 } from './config.js';
import { isKept } from './firstPass.js';
import type { FinalRow, PerSide, RestoreNote, Token } from './types.js';

export interface RestoreParams {
  readonly maxChars: number;
  readonly longRunChars: number;
  readonly windowSec: number;
}

export const RESTORE_PARAMS: RestoreParams = Object.freeze({
  maxChars: C.restoreIslandMaxChars,
  longRunChars: C.restoreLongRunChars,
  windowSec: C.restoreWindowSec,
});

type Kind = 'duplicate' | 'moved';
type Role = 'own' | 'restorable' | null;

interface Judgement {
  readonly side: Side;
  readonly other: Side;
  readonly kind: Kind;
  readonly island: readonly number[];
  readonly islandChars: number;
  readonly counterpart: readonly number[];
  readonly restore: readonly number[];
  readonly cost: number;
}

export interface RestoreTally {
  readonly islands: PerSide<number>;
  readonly islandChars: PerSide<number>;
  readonly moved: { readonly runs: number; readonly chars: number; readonly restoredTokens: number; readonly restoredChars: number };
  readonly duplicateNotActedOn: { readonly runs: number; readonly chars: number };
  readonly cancelled: number;
}

export interface RestorePlan {
  readonly drop: PerSide<ReadonlyMap<number, Judgement>>;
  readonly restore: PerSide<ReadonlyMap<number, Judgement>>;
  readonly tally: RestoreTally;
}

interface TimedChar {
  readonly c: string;
  readonly t: number;
  readonly i: number;
}

const other = (s: Side): Side => (s === 'L' ? 'R' : 'L');

function charsOf(tok: Token): TimedChar[] {
  const cs = tok.norm;
  const dur = tok.end - tok.start;
  return cs.map((c, k) => ({ c, t: tok.start + (dur * (k + 0.5)) / cs.length, i: tok.i }));
}

const nChars = (rows: readonly FinalRow[], toks: readonly number[]): number => toks.reduce((a, i) => a + rows[i]!.tok.norm.length, 0);

type Keep = (r: FinalRow, i: number) => boolean;

/** keep が真の行が続く範囲（単語の番号の並び） */
function runsOf(rows: readonly FinalRow[], keep: Keep): number[][] {
  const done: number[][] = [];
  let cur: number[] = [];
  rows.forEach((r, i) => {
    if (keep(r, i)) cur.push(i);
    else if (cur.length) {
      done.push(cur);
      cur = [];
    }
  });
  if (cur.length) done.push(cur);
  return done;
}

/** 単語の番号 → それを含む連なり（keep の）の字数 */
function runCharsByToken(rows: readonly FinalRow[], keep: Keep): Map<number, number> {
  const out = new Map<number, number>();
  for (const run of runsOf(rows, keep)) {
    const n = nChars(rows, run);
    for (const i of run) out.set(i, n);
  }
  return out;
}

/** k から dir の向きに、同じ句の中で最も近い判定済みの単語の第1段の分類（own か bleed）。無ければ null */
function nearestDecided(rows: readonly FinalRow[], k: number, dir: number): 'own' | 'bleed' | null {
  for (let j = k + dir; j >= 0 && j < rows.length && rows[j]!.phrase === rows[k]!.phrase; j += dir) {
    const cls = rows[j]!.cls;
    if (cls === 'own' || cls === 'bleed') return cls;
  }
  return null;
}

/** first〜last の前後の最も近い判定済みの単語がどれも cls（少なくとも1つある） */
function contextIs(rows: readonly FinalRow[], first: number, last: number, cls: 'own' | 'bleed'): boolean {
  const around = [nearestDecided(rows, first, -1), nearestDecided(rows, last, +1)].filter((c) => c !== null);
  return around.length > 0 && around.every((c) => c === cls);
}

interface Island {
  readonly toks: readonly number[];
  readonly n: number;
}

function islandsOf(rows: readonly FinalRow[], p: RestoreParams): Island[] {
  return runsOf(rows, isKept)
    .map((toks) => ({ toks, n: nChars(rows, toks) }))
    .filter(({ toks, n }) => n >= 1 && n <= p.maxChars && contextIs(rows, toks[0]!, toks[toks.length - 1]!, 'bleed'));
}

function roleOf(rows: readonly FinalRow[], i: number): Role {
  const r = rows[i]!;
  if (isKept(r)) return r.cls === 'own' ? 'own' : null;
  if (r.cls === 'bleed' && r.reason === 'bleed' && contextIs(rows, i, i, 'own')) return 'restorable';
  return null;
}

/** 時間が [t0, t1] の ±pad に入る O の単語（最初から最後までの続いた範囲） */
function nearbyTokens(rows: readonly FinalRow[], t0: number, t1: number, pad: number): number[] {
  let first = -1;
  let last = -1;
  rows.forEach((r, i) => {
    if (r.tok.end >= t0 - pad && r.tok.start <= t1 + pad) {
      if (first < 0) first = i;
      last = i;
    }
  });
  if (first < 0) return [];
  return Array.from({ length: last - first + 1 }, (_, k) => first + k);
}

interface Occurrence {
  readonly toks: readonly number[];
  readonly cost: number;
}

function occurrences(islandChars: readonly TimedChar[], oChars: readonly TimedChar[], win: number): Occurrence[] {
  const n = islandChars.length;
  const out: Occurrence[] = [];
  for (let s = 0; s + n <= oChars.length; s++) {
    const part = oChars.slice(s, s + n);
    if (!part.every((o, k) => o.c === islandChars[k]!.c && Math.abs(o.t - islandChars[k]!.t) <= win)) continue;
    out.push({ toks: [...new Set(part.map((o) => o.i))], cost: part.reduce((a, o, k) => a + Math.abs(o.t - islandChars[k]!.t), 0) });
  }
  return out;
}

interface Solid {
  readonly keep: Keep;
  readonly runChars: Map<number, number>;
}

/** 残した連なりから、その側の島の単語を除いたもの（2つの島が互いを裏づけないように） */
function solidRuns(rows: readonly FinalRow[], islands: readonly Island[]): Solid {
  const islandToks = new Set(islands.flatMap((x) => x.toks));
  const keep: Keep = (r, i) => isKept(r) && !islandToks.has(i);
  return { keep, runChars: runCharsByToken(rows, keep) };
}

function occurrenceKind(occ: Occurrence, rowsO: readonly FinalRow[], roles: ReadonlyMap<number, Role>, solidO: Solid, p: RestoreParams): Kind | null {
  const rs = occ.toks.map((i) => roles.get(i) ?? null);
  if (rs.some((r) => r === null)) return null;
  if (rs.every((r) => r === 'own')) return occ.toks.every((i) => (solidO.runChars.get(i) ?? 0) >= p.longRunChars) ? 'duplicate' : null;
  const restoreSet = new Set(occ.toks.filter((i) => roles.get(i) === 'restorable'));
  const after = runCharsByToken(rowsO, (r, i) => solidO.keep(r, i) || restoreSet.has(i));
  return occ.toks.every((i) => (after.get(i) ?? 0) >= p.longRunChars) ? 'moved' : null;
}

function judgeIsland(side: Side, island: Island, rows: PerSide<readonly FinalRow[]>, ctx: PerSide<Solid>, p: RestoreParams): Judgement | null {
  const O = other(side);
  const rowsO = rows[O];
  const iChars = island.toks.flatMap((i) => charsOf(rows[side][i]!.tok));
  const t0 = Math.min(...iChars.map((c) => c.t));
  const t1 = Math.max(...iChars.map((c) => c.t));
  const near = nearbyTokens(rowsO, t0, t1, p.windowSec);
  const roles = new Map(near.map((i) => [i, roleOf(rowsO, i)] as const));
  const oChars = near.flatMap((i) => charsOf(rowsO[i]!.tok));
  const kinds = occurrences(iChars, oChars, p.windowSec)
    .map((occ) => ({ ...occ, kind: occurrenceKind(occ, rowsO, roles, ctx[O], p) }))
    .filter((occ): occ is Occurrence & { kind: Kind } => occ.kind !== null)
    .sort((a, b) => (a.kind === b.kind ? a.cost - b.cost : a.kind === 'duplicate' ? -1 : 1));
  const best = kinds[0];
  if (!best) return null;
  return Object.freeze({
    side, other: O, kind: best.kind, island: island.toks, islandChars: island.n, counterpart: best.toks,
    restore: best.kind === 'moved' ? best.toks.filter((i) => roles.get(i) === 'restorable') : [], cost: round2(best.cost),
  });
}

function tallyOf(rows: PerSide<readonly FinalRow[]>, islands: PerSide<readonly Island[]>, moved: readonly Judgement[], dup: readonly Judgement[], cancelled: number): RestoreTally {
  return {
    islands: { L: islands.L.length, R: islands.R.length },
    islandChars: { L: islands.L.reduce((a, x) => a + x.n, 0), R: islands.R.reduce((a, x) => a + x.n, 0) },
    moved: {
      runs: moved.length,
      chars: moved.reduce((a, j) => a + nChars(rows[j.side], j.island), 0),
      restoredTokens: moved.reduce((a, j) => a + j.restore.length, 0),
      restoredChars: moved.reduce((a, j) => a + nChars(rows[j.other], j.restore), 0),
    },
    duplicateNotActedOn: { runs: dup.length, chars: dup.reduce((a, j) => a + nChars(rows[j.side], j.island), 0) },
    cancelled,
  };
}

/** 戻す手順の計画。rows は3文字の照合と島の規則のあとの行。'moved' の判定だけが行を変える */
export function planRestore(rows: PerSide<readonly FinalRow[]>, p: RestoreParams = RESTORE_PARAMS): RestorePlan {
  const islands = { L: islandsOf(rows.L, p), R: islandsOf(rows.R, p) };
  const ctx = { L: solidRuns(rows.L, islands.L), R: solidRuns(rows.R, islands.R) };
  const judged = SIDES.flatMap((s) => islands[s].map((isl) => judgeIsland(s, isl, rows, ctx, p)).filter((j): j is Judgement => j !== null));
  const judgedToks = { L: new Set<number>(), R: new Set<number>() };
  for (const j of judged) for (const i of j.island) judgedToks[j.side].add(i);
  const conflict = (j: Judgement): boolean => j.counterpart.some((i) => judgedToks[j.other].has(i));
  const moved = judged.filter((j) => j.kind === 'moved' && !conflict(j));
  const cancelled = judged.filter((j) => j.kind === 'moved' && conflict(j)).length;
  const dup = judged.filter((j) => j.kind === 'duplicate');
  const mapOf = (entries: (readonly [number, Judgement])[]): ReadonlyMap<number, Judgement> => new Map(entries);
  const drop = (s: Side) => mapOf(moved.filter((j) => j.side === s).flatMap((j) => j.island.map((i) => [i, j] as const)));
  const restore = (s: Side) => mapOf(moved.filter((j) => j.other === s).flatMap((j) => j.restore.map((i) => [i, j] as const)));
  return {
    drop: { L: drop('L'), R: drop('R') },
    restore: { L: restore('L'), R: restore('R') },
    tally: tallyOf(rows, islands, moved, dup, cancelled),
  };
}

const note = (j: Judgement): RestoreNote => ({ side: j.side, island: j.island, with: `${j.other}:${j.restore.join(',')}` });

/** 計画を当てた、1つの側の新しい行（drop の形）。島は落とし（restore_moved）、相手の単語は戻す（restored） */
export function applyRestore(rows: readonly FinalRow[], side: Side, plan: RestorePlan): FinalRow[] {
  return rows.map((r, i): FinalRow => {
    const d = plan.drop[side].get(i);
    if (d) {
      const dropRule = r.dropRule ? `${r.dropRule}+restore_moved` : 'restore_moved';
      return Object.freeze({ ...r, reason: 'xmatch_drop', prevReason: r.reason, overlap: false, dropRule, restore: note(d) });
    }
    const s = plan.restore[side].get(i);
    if (s) return Object.freeze({ ...r, reason: 'restored', prevReason: r.reason, restore: note(s) });
    return r;
  });
}
