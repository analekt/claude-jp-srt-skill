/**
 * 第1段：単語ごとの音量の差 → 自分の声（own）・かぶり（bleed）・どちらとも言えない（amb）。
 * amb は同じ句の中で最も近い判定済みの単語に従い、句に無ければ MID のどちら側かで決める。
 */
import type { Side } from '../split.js';
import { BLEED_CONFIG as C } from './config.js';
import type { FirstClass, FirstRow, Levels, Reason, SideThresholds, Token } from './types.js';

const KEEP_REASONS: ReadonlySet<Reason> = new Set<Reason>(['own', 'amb_near_own', 'amb_mid_own', 'restored', 'no_level_keep']);

/** 残す単語か */
export const isKept = (row: { readonly reason: Reason }): boolean => KEEP_REASONS.has(row.reason);

/**
 * 単語の音量の差（自分 − 相手、dB）：[開始 − 60 ms, 終了 + 60 ms] のフレーム（音声の範囲に切り詰める）のうち、
 * 自分のチャンネルが大きい上位半分（同じ大きさは番号の小さい順）の差の平均。範囲が空なら null
 */
export function tokenDiff(levels: Levels, tok: Token, side: Side): number | null {
  const own = side === 'L' ? levels.L : levels.R;
  const other = side === 'L' ? levels.R : levels.L;
  const a = Math.max(0, Math.floor((tok.start - C.tokenPadSec) / levels.frameSec));
  const b = Math.min(levels.n - 1, Math.ceil((tok.end + C.tokenPadSec) / levels.frameSec) - 1);
  if (b < a) return null;
  const frames = Array.from({ length: b - a + 1 }, (_, k) => a + k).sort((p, q) => own[q]! - own[p]! || p - q);
  const top = frames.slice(0, Math.ceil(frames.length / 2));
  // 足す順も参照実装と同じ（(acc + 自分) − 相手）にする。丸めの違いで判定が変わらないように
  return top.reduce((acc, f) => acc + own[f]! - other[f]!, 0) / top.length;
}

function firstClass(diff: number | null, th: SideThresholds): FirstClass {
  if (diff === null) return 'no_level';
  if (diff >= th.own) return 'own';
  if (diff <= th.bleed) return 'bleed';
  return 'amb';
}

/** 単語ごとの句の番号：開始 −（それまでの最も遅い終了）が phraseGapSec 以上なら新しい句 */
function phraseIds(tokens: readonly Token[]): number[] {
  let id = 0;
  let lastEnd = -Infinity;
  return tokens.map((t) => {
    if (t.start - lastEnd >= C.phraseGapSec) id += 1;
    lastEnd = Math.max(lastEnd, t.end);
    return id;
  });
}

const centre = (t: Token): number => (t.start + t.end) / 2;

interface Pending {
  readonly tok: Token;
  readonly diff: number | null;
  readonly cls: FirstClass;
  readonly phrase: number;
}

/** 句ごとの行の範囲 [最初, 最後]。句の番号は減らないので、同じ句の行は続いて並ぶ */
function phraseRanges(rows: readonly Pending[]): Map<number, readonly [number, number]> {
  const ranges = new Map<number, readonly [number, number]>();
  rows.forEach((r, k) => {
    const cur = ranges.get(r.phrase);
    ranges.set(r.phrase, cur ? [cur[0], k] : [k, k]);
  });
  return ranges;
}

/** 同じ句で中心時刻が最も近い判定済みの単語の分類。同じ近さなら前の単語 */
function nearestDecided(rows: readonly Pending[], k: number, range: readonly [number, number]): FirstClass | null {
  let best: { d: number; cls: FirstClass } | null = null;
  const c = centre(rows[k]!.tok);
  for (let j = range[0]; j <= range[1]; j++) {
    const r = rows[j]!;
    if (r.cls !== 'own' && r.cls !== 'bleed') continue;
    const d = Math.abs(centre(r.tok) - c);
    if (!best || d < best.d) best = { d, cls: r.cls };
  }
  return best?.cls ?? null;
}

function resolveReason(rows: readonly Pending[], k: number, range: readonly [number, number], th: SideThresholds): Reason {
  const r = rows[k]!;
  if (r.cls === 'own' || r.cls === 'bleed') return r.cls;
  const near = nearestDecided(rows, k, range);
  if (near) return near === 'own' ? 'amb_near_own' : 'amb_near_bleed';
  if (r.diff === null) return 'no_level_keep';
  return r.diff >= th.midX ? 'amb_mid_own' : 'amb_mid_bleed';
}

/** 1つの側の第1段 */
export function firstPass(tokens: readonly Token[], levels: Levels, side: Side, th: SideThresholds): FirstRow[] {
  const ids = phraseIds(tokens);
  const rows: Pending[] = tokens.map((tok, k) => {
    const diff = tokenDiff(levels, tok, side);
    return { tok, diff, cls: firstClass(diff, th), phrase: ids[k]! };
  });
  const ranges = phraseRanges(rows);
  return rows.map((r, k) => Object.freeze({ ...r, reason: resolveReason(rows, k, ranges.get(r.phrase)!, th) }));
}
