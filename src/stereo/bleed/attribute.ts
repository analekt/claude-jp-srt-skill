/**
 * 左右に1人ずつ振った2人の収録で、左と右の文字起こしの単語ごとに、その人の声か、相手の声のかぶりかを決める。
 * 手順（凍結した参照実装 filter-final の drop の形と同じ）：
 *   較正 → 第1段（音量の差）→ 3文字の照合と島の規則（第1段の写しに対して）→ まとめる → 移った語を戻す
 */
import type { Side } from '../split.js';
import { calibrate, type Calibration } from './calibrate.js';
import { round2 } from './config.js';
import { crossMatch, type CrossMatchTally } from './crossMatch.js';
import { firstPass, isKept } from './firstPass.js';
import { ISLAND_PARAMS, islandRule, type IslandSideTally } from './island.js';
import { resolveRows } from './resolve.js';
import { applyRestore, planRestore, type RestoreTally } from './restore.js';
import { keptRuns } from './runs.js';
import { parseTokens } from './tokens.js';
import type { BleedRow, FinalRow, Levels, PerSide } from './types.js';

export { CalibrationError, type Calibration } from './calibrate.js';
export { BLEED_RULE_VERSION } from './config.js';
export type { BleedRow, Levels } from './types.js';

export interface SideResult {
  /** 単語ごとの判定（単語の行の順） */
  readonly rows: readonly BleedRow[];
  /** 残す単語の番号 */
  readonly kept: ReadonlySet<number>;
}

export interface BleedTally {
  readonly crossMatch: CrossMatchTally;
  readonly island: PerSide<IslandSideTally>;
  readonly restore: RestoreTally;
}

export interface Attribution {
  readonly calib: Calibration;
  readonly sides: PerSide<SideResult>;
  readonly tally: BleedTally;
}

/** 音量の並びの形を確かめる（壊れた入力で、黙って違う判定をしないように） */
function checkLevels(levels: Levels): void {
  const { n, frameSec, L, R } = levels;
  if (!Number.isInteger(n) || n < 1) throw new Error(`音量のフレームの数が正しくありません: ${n}`);
  if (!(frameSec > 0)) throw new Error(`音量のフレームの長さが正しくありません: ${frameSec}`);
  if (L.length < n || R.length < n) throw new Error(`音量のフレームが足りません（${n} 個のはずが L ${L.length}、R ${R.length}）`);
}

function toRow(r: FinalRow): BleedRow {
  return {
    i: r.tok.i,
    start: r.tok.start,
    end: r.tok.end,
    text: r.tok.text,
    diff: r.diff === null ? null : round2(r.diff),
    firstPass: r.cls,
    phrase: r.phrase,
    reason: r.reason,
    ...(r.prevReason ? { prevReason: r.prevReason } : {}),
    ...(r.dropRule ? { dropRule: r.dropRule } : {}),
    overlap: r.overlap,
    kept: isKept(r),
    ...(r.against ? { against: r.against } : {}),
    ...(r.restore ? { restore: r.restore } : {}),
  };
}

function sideResult(rows: readonly FinalRow[]): SideResult {
  const out = Object.freeze(rows.map(toRow));
  return Object.freeze({ rows: out, kept: new Set(out.filter((r) => r.kept).map((r) => r.i)) });
}

/**
 * rawL・rawR は左と右の文字起こし（fluidaudiocli の出力のまま。単語の行が無くてもよい）、levels は左右の音量。
 * 左右の音量の差から2人を見分けられなければ CalibrationError
 */
export function attribute(rawL: string, rawR: string, levels: Levels): Attribution {
  checkLevels(levels);
  const calib = calibrate(levels);
  const th = calib.sides;
  const tok = { L: parseTokens(rawL), R: parseTokens(rawR) };
  const first = { L: firstPass(tok.L, levels, 'L', th.L), R: firstPass(tok.R, levels, 'R', th.R) };
  // 3文字の照合と島の規則は、どちらも第1段の同じ写しと、その残した連なりを読む
  const runs = { L: keptRuns(first.L, isKept), R: keptRuns(first.R, isKept) };
  const xm = crossMatch(first, th, runs, ISLAND_PARAMS);
  const isl = islandRule(first, runs, ISLAND_PARAMS);
  const rows0 = resolveRows(first, xm, isl);
  // 戻す手順は、それまでの判定のあとの行を1つの写しとして読む
  const plan = planRestore(rows0);
  const final = (s: Side) => sideResult(applyRestore(rows0[s], s, plan));
  return Object.freeze({
    calib,
    sides: Object.freeze({ L: final('L'), R: final('R') }),
    tally: { crossMatch: xm.tally, island: isl.tally, restore: plan.tally },
  });
}
