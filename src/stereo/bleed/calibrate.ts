/**
 * 録音ごとの自動の較正。有効なフレームの L−R の分布から、2人の山と、そのあいだの谷（MID）を求め、
 * 側ごとの「自分の声」「かぶり」の閾値を決める。
 */
import { BLEED_CONFIG as C, round2 } from './config.js';
import type { Levels, PerSide, SideThresholds } from './types.js';

/** 左右の音量の差から2人を見分けられなかった（山が2つ見つからない、山の外側が空） */
export class CalibrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalibrationError';
  }
}

export interface Calibration {
  readonly activeFrames: number;
  readonly activeThrDb: PerSide<number>;
  readonly mid: number;
  readonly centreL: number;
  readonly centreR: number;
  readonly sigmaL: number;
  readonly sigmaR: number;
  readonly valleyToPeak: number;
  /** 判定に使う閾値（own と bleed は小数2桁に丸めたもの） */
  readonly sides: PerSide<SideThresholds>;
  /** 報告用（判定には使わない）。片側が空なら NaN */
  readonly reportOnly: { readonly empiricalBleedSideP90: PerSide<number> };
  /** 例：'L: bleed threshold >= MID' */
  readonly warnings: readonly string[];
}

/** 並べた値の floor(p × (n−1)) 番目。空なら NaN */
function percentile(values: ArrayLike<number>, p: number): number {
  const s = Float64Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))] ?? NaN;
}

const median = (values: ArrayLike<number>): number => percentile(values, 0.5);

/** 有効なフレーム（L か R が、そのチャンネルの p99 から activeBelowP99Db 以内）の L−R */
function activeDiffs(levels: Levels): { diffs: number[]; thrL: number; thrR: number } {
  const thrL = percentile(levels.L.subarray(0, levels.n), 0.99) - C.activeBelowP99Db;
  const thrR = percentile(levels.R.subarray(0, levels.n), 0.99) - C.activeBelowP99Db;
  const diffs: number[] = [];
  for (let f = 0; f < levels.n; f++) {
    if (levels.L[f]! >= thrL || levels.R[f]! >= thrR) diffs.push(levels.L[f]! - levels.R[f]!);
  }
  return { diffs, thrL, thrR };
}

interface Histogram {
  readonly smooth: Float64Array;
  readonly x: (i: number) => number;
  readonly nb: number;
}

function smoothedHistogram(diffs: readonly number[]): Histogram {
  const { histMinDb: lo, histMaxDb: hi, histBinDb: bin, histSmoothSigmaDb: sig } = C;
  const nb = Math.round((hi - lo) / bin) + 1;
  const raw = new Float64Array(nb);
  for (const d of diffs) {
    const b = Math.round((Math.min(hi, Math.max(lo, d)) - lo) / bin);
    raw[b] = raw[b]! + 1;
  }
  const r = Math.ceil((3 * sig) / bin);
  const kernel = Array.from({ length: 2 * r + 1 }, (_, k) => Math.exp(-0.5 * (((k - r) * bin) / sig) ** 2));
  const smooth = new Float64Array(nb);
  for (let i = 0; i < nb; i++) {
    let acc = 0;
    let w = 0;
    for (let k = -r; k <= r; k++) {
      if (i + k < 0 || i + k >= nb) continue;
      acc += raw[i + k]! * kernel[k + r]!;
      w += kernel[k + r]!;
    }
    smooth[i] = acc / w;
  }
  return { smooth, x: (i) => lo + i * bin, nb };
}

interface Humps {
  readonly centreR: number;
  readonly centreL: number;
  readonly mid: number;
  readonly peakR: number;
  readonly peakL: number;
  readonly valley: number;
}

/** minHumpSepDb 以上離れた2つの極大のうち、低いほうの高さが最も大きい組。MID はそのあいだの谷 */
function findHumps(hist: Histogram): Humps {
  const { smooth: s, x, nb } = hist;
  const peaks: number[] = [];
  for (let i = 1; i < nb - 1; i++) if (s[i]! > s[i - 1]! && s[i]! >= s[i + 1]!) peaks.push(i);
  let best: { a: number; b: number; score: number } | null = null;
  for (const a of peaks) {
    for (const b of peaks) {
      if (x(b) - x(a) < C.minHumpSepDb) continue;
      const score = Math.min(s[a]!, s[b]!);
      if (!best || score > best.score) best = { a, b, score };
    }
  }
  if (!best) throw new CalibrationError('calibration: could not find two humps in the L-R distribution');
  let v = best.a;
  for (let i = best.a; i <= best.b; i++) if (s[i]! < s[v]!) v = i;
  return { centreR: x(best.a), centreL: x(best.b), mid: x(v), peakR: s[best.a]!, peakL: s[best.b]!, valley: s[v]! };
}

/** 山の外側（MID から遠い側）の半分から求めた、半正規分布の σ */
function outerSigma(diffs: readonly number[], centre: number, outward: number): number {
  const dev = diffs.filter((d) => outward * (d - centre) > 0).map((d) => outward * (d - centre));
  if (dev.length === 0) throw new CalibrationError('calibration: empty outer half of a hump');
  return median(dev) * C.madToSigma;
}

/** かぶり側の有効フレームの P90（MID の向き）。報告用 */
function empiricalTowardMid(diffs: readonly number[], mid: number, side: 'L' | 'R'): number {
  const own = side === 'L' ? diffs.filter((d) => d < mid) : diffs.filter((d) => d > mid).map((d) => -d);
  return percentile(own, 0.9);
}

const bleedFrom = (c: number, s: number): number => c + C.bleedP90Z * s + C.bleedAboveP90Db;

/**
 * 側ごとの閾値（x = 自分 − 相手。L は L−R、R は R−L）。
 *  own:   x >= midX + ownMarginDb
 *  bleed: x <= c + z90 × σ + 1.5 dB（c と σ は相手の山を x で表したもの）
 * 山が2つ見つからなければ CalibrationError
 */
export function calibrate(levels: Levels): Calibration {
  const { diffs, thrL, thrR } = activeDiffs(levels);
  const humps = findHumps(smoothedHistogram(diffs));
  const sigmaL = outerSigma(diffs, humps.centreL, +1);
  const sigmaR = outerSigma(diffs, humps.centreR, -1);
  const raw = {
    L: { midX: humps.mid, own: humps.mid + C.ownMarginDb, bleed: bleedFrom(humps.centreR, sigmaR) },
    R: { midX: -humps.mid, own: -humps.mid + C.ownMarginDb, bleed: bleedFrom(-humps.centreL, sigmaL) },
  };
  const warnings = (['L', 'R'] as const).filter((s) => raw[s].bleed >= raw[s].midX).map((s) => `${s}: bleed threshold >= MID`);
  const rounded = (t: SideThresholds): SideThresholds => Object.freeze({ midX: t.midX, own: round2(t.own), bleed: round2(t.bleed) });
  return Object.freeze({
    activeFrames: diffs.length,
    activeThrDb: { L: round2(thrL), R: round2(thrR) },
    mid: humps.mid,
    centreL: humps.centreL,
    centreR: humps.centreR,
    sigmaL: round2(sigmaL),
    sigmaR: round2(sigmaR),
    valleyToPeak: round2(humps.valley / Math.min(humps.peakL, humps.peakR)),
    sides: Object.freeze({ L: rounded(raw.L), R: rounded(raw.R) }),
    reportOnly: {
      empiricalBleedSideP90: {
        L: round2(empiricalTowardMid(diffs, humps.mid, 'L')),
        R: round2(empiricalTowardMid(diffs, humps.mid, 'R')),
      },
    },
    warnings,
  });
}
