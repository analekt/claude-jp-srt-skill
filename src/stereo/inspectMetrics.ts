/**
 * 「左右に1人ずつの2人の収録か」の判定の計算（ファイルを読まない純粋な部分）。
 * 調査の試作（手順0の inspect.mjs）と同じ計算と閾値。55分の見本・左右を同じにした音・片側を無音にした音・
 * 左右を混ぜた音・AAC にしたもので、期待どおりの判定になることを確かめてある（2026-12-18）。
 * ただし片側に話し声が無いかの判定（silentSides）だけは、2026-12-19の見直しで試作から変えた。
 * 閾値は1つの収録から見た推定なので、変えるときは同じ材料で確かめ直す
 */

export const INSPECT_SETTINGS = Object.freeze({
  sampleRate: 16_000,
  /** 読む区間の長さ（秒）と、ファイルの中の位置（長さに対する割合） */
  windowSec: 20,
  windowAt: Object.freeze([0.2, 0.5, 0.8]),
  frameMs: 10,
  /** フレームの電力を、前後あわせて5フレーム（50ms）で平らにする */
  smoothFrames: 5,
  /** デジタルの無音の dB（これより下げない） */
  floorDb: -100,
  /** 左右の差（dB）は ±40 までにそろえる */
  diffClampDb: 40,
  /** 左右の大きいほうが、全体の上位1%から30dB以内のフレームを「鳴っている」とする */
  activeBelowPeakDb: 30,
  noiseFloorPct: 0.1,
  peakPct: 0.99,
  /** 2つの山の境目から ±6dB 未満の差を「どちらともいえない」とする */
  ambiguousHalfWidthDb: 6,
  /** 境目から3dB以上その側に寄っていれば、その側が優勢 */
  dominanceBeyondDb: 3,
  kmeansInitDb: 10,
  /** 鳴っているフレームがこれ（1秒分）より少なければ、2つの山を信じない */
  minActiveFrames: 100,
});
export type InspectSettings = typeof INSPECT_SETTINGS;

export const INSPECT_THRESHOLDS = Object.freeze({
  twoSpeakers: Object.freeze({ maxCorr: 0.5, minSpacingDb: 15, maxAmbiguous: 0.35, minDominance: 0.05 }),
  dualMono: Object.freeze({ minCorr: 0.9, maxSideVsSumDb: -20 }),
  /**
   * 話し声の無い側。大きさがほぼ一定（上位1%が雑音の床から flatWithinDb 以内）なら、大きさによらず話し声の無い側とする
   * （使っていない入力のハムや雑音、タイムコードのような、一定の音だけの側。測ると床から0〜1dB）。
   * 少しだけ変わる（minPeakAboveFloorDb 以内）側は、静かなときだけ話し声の無い側とする。
   * 静かとは、もう一方の側より20dB以上小さいか、-50dBFS以下（左右とも無音のファイルも拾う）。
   * 雑音の大きいマイクでは、話し声の入った側でも上位1%が床から15dB以内になる（見直しの材料で14.5dB）が、
   * 2人の収録では相手の声が10〜15dB小さく入るので、話し声のある側がもう一方より20dB以上小さくなることはまず無い
   */
  oneSideSilent: Object.freeze({ flatWithinDb: 6, minPeakAboveFloorDb: 15, quietBelowOtherDb: 20, quietAbsoluteDb: -50 }),
});
export type InspectThresholds = typeof INSPECT_THRESHOLDS;

/**
 * two_speakers＝左右に1人ずつ分かれている、mixed_stereo＝ステレオだが左右に混ざっている、
 * dual_mono＝左右がほぼ同じ音、one_side_silent＝片側に話し声が無い（無音か、ほぼ一定の雑音だけ）
 */
export type StereoVerdict = 'two_speakers' | 'mixed_stereo' | 'dual_mono' | 'one_side_silent';

export interface ReadWindow {
  readonly start: number;
  readonly dur: number;
}

/**
 * 読む区間：20%・50%・80% の位置から20秒ずつ（音声からはみ出さないよう前にずらす）。20秒以下なら全体を1回。
 * 重なる区間（約67秒より短い音声）は1つにまとめる（同じ音を2回数えない）。durationSec は音声の長さ（media.ts の audioDurationOf）
 */
export function windowPlan(durationSec: number, s: InspectSettings = INSPECT_SETTINGS): readonly ReadWindow[] {
  if (durationSec <= s.windowSec) return [Object.freeze({ start: 0, dur: durationSec })];
  const spans = s.windowAt
    .map((p) => Math.min(p * durationSec, durationSec - s.windowSec))
    .map((start) => ({ start, end: start + s.windowSec }));
  return mergeSpans(spans).map((w) => Object.freeze({ start: w.start, dur: w.end - w.start }));
}

/** 始まりの順に並んだ区間のうち、重なる（接する）ものをまとめる */
function mergeSpans(spans: readonly { start: number; end: number }[]): readonly { start: number; end: number }[] {
  return spans.reduce<{ start: number; end: number }[]>((acc, w) => {
    const last = acc.at(-1);
    if (last !== undefined && w.start <= last.end) return [...acc.slice(0, -1), { start: last.start, end: Math.max(last.end, w.end) }];
    return [...acc, w];
  }, []);
}

/** 相関と、左右の差・和の電力を出すための、標本の和 */
export interface SampleSums {
  readonly n: number;
  readonly sl: number;
  readonly sr: number;
  readonly sll: number;
  readonly srr: number;
  readonly slr: number;
}

/** フレームごとの左右の大きさ（dB、平らにしたもの）と、標本の和 */
export interface FrameLevels {
  readonly L: Float64Array;
  readonly R: Float64Array;
  readonly sums: SampleSums;
}

const toDb = (p: number, floor: number) => Math.max(floor, 10 * Math.log10(p > 0 ? p : 1e-30));

/** 16bit のステレオ（左右交互）から、フレームごとの大きさを出す */
export function framesOf(pcm: Int16Array, s: InspectSettings = INSPECT_SETTINGS): FrameLevels {
  const hop = Math.round((s.sampleRate * s.frameMs) / 1000);
  const nFrames = Math.floor(pcm.length / 2 / hop);
  const powL = new Float64Array(nFrames);
  const powR = new Float64Array(nFrames);
  let sl = 0, sr = 0, sll = 0, srr = 0, slr = 0;
  for (let f = 0; f < nFrames; f += 1) {
    let a = 0, b = 0;
    for (let i = 0; i < hop; i += 1) {
      const k = 2 * (f * hop + i);
      const l = (pcm[k] ?? 0) / 32768;
      const r = (pcm[k + 1] ?? 0) / 32768;
      a += l * l;
      b += r * r;
      sl += l; sr += r; sll += l * l; srr += r * r; slr += l * r;
    }
    powL[f] = a / hop;
    powR[f] = b / hop;
  }
  return Object.freeze({
    L: smooth(powL, s), R: smooth(powR, s),
    sums: Object.freeze({ n: nFrames * hop, sl, sr, sll, srr, slr }),
  });
}

function smooth(p: Float64Array, s: InspectSettings): Float64Array {
  const half = Math.floor(s.smoothFrames / 2);
  return Float64Array.from(p, (_, f) => {
    const lo = Math.max(0, f - half);
    const hi = Math.min(p.length - 1, f + half);
    let acc = 0;
    for (let j = lo; j <= hi; j += 1) acc += p[j] ?? 0;
    return toDb(acc / (hi - lo + 1), s.floorDb);
  });
}

/** いくつかの区間のフレームを、1つにまとめる（判定はまとめたもので行う） */
export function concatFrames(list: readonly FrameLevels[]): FrameLevels {
  const len = list.reduce((acc, f) => acc + f.L.length, 0);
  const L = new Float64Array(len);
  const R = new Float64Array(len);
  let offset = 0;
  for (const f of list) {
    L.set(f.L, offset);
    R.set(f.R, offset);
    offset += f.L.length;
  }
  const zero: SampleSums = { n: 0, sl: 0, sr: 0, sll: 0, srr: 0, slr: 0 };
  const sums = list.reduce<SampleSums>((acc, f) => ({
    n: acc.n + f.sums.n, sl: acc.sl + f.sums.sl, sr: acc.sr + f.sums.sr,
    sll: acc.sll + f.sums.sll, srr: acc.srr + f.sums.srr, slr: acc.slr + f.sums.slr,
  }), zero);
  return Object.freeze({ L, R, sums: Object.freeze(sums) });
}

export interface SideLevels {
  /** 下から10%のフレームの大きさ（雑音の床） */
  readonly floorDb: number;
  /** 上から1%のフレームの大きさ */
  readonly p99Db: number;
  readonly peakAboveFloorDb: number;
}

export interface StereoMetrics {
  readonly frames: number;
  readonly activeFrames: number;
  /** 標本の相関。片側の音がまったく動かないときは null */
  readonly corr: number | null;
  /** 左右の差（L−R）の電力が、和（L＋R）の電力より何dB小さいか */
  readonly sideVsSumDb: number;
  readonly left: SideLevels;
  readonly right: SideLevels;
  /** 左右の差（dB）の2つの山の間隔。山が2つに分かれなければ 0 */
  readonly spacingDb: number;
  readonly boundaryDb: number | null;
  /** 鳴っているフレームのうち、境目から ±6dB 未満のものの割合 */
  readonly ambiguousShare: number;
  /** 鳴っているフレームのうち、左（右）が3dB以上優勢なものの割合 */
  readonly leftDominantShare: number;
  readonly rightDominantShare: number;
}

export function metrics(frames: FrameLevels, s: InspectSettings = INSPECT_SETTINGS): StereoMetrics {
  const { L, R, sums } = frames;
  const { n, sl, sr, sll, srr, slr } = sums;
  const varL = n * sll - sl * sl;
  const varR = n * srr - sr * sr;
  const corr = varL > 0 && varR > 0 ? (n * slr - sl * sr) / Math.sqrt(varL * varR) : null;
  // (L-R)^2 と (L+R)^2 の和を、同じ標本の和から出す
  const side = sll + srr - 2 * slr;
  const mid = sll + srr + 2 * slr;
  const sideVsSumDb = toDb(side / Math.max(mid, 1e-30), s.floorDb);

  const left = sideLevels(L, s);
  const right = sideLevels(R, s);
  const gate = Math.max(left.p99Db, right.p99Db) - s.activeBelowPeakDb;
  const d: number[] = [];
  for (let f = 0; f < L.length; f += 1) {
    const l = L[f] ?? s.floorDb;
    const r = R[f] ?? s.floorDb;
    if (Math.max(l, r) >= gate) d.push(Math.max(-s.diffClampDb, Math.min(s.diffClampDb, l - r)));
  }
  const km = twoMeans(d, s.kmeansInitDb);
  const two = km !== null && d.length >= s.minActiveFrames ? km : null;
  const boundary = two === null ? null : (two.hi + two.lo) / 2;
  const share = (pred: (x: number) => boolean) => (d.length > 0 ? d.filter(pred).length / d.length : 0);
  return Object.freeze({
    frames: L.length,
    activeFrames: d.length,
    corr,
    sideVsSumDb,
    left,
    right,
    spacingDb: two === null ? 0 : two.hi - two.lo,
    boundaryDb: boundary,
    ambiguousShare: boundary === null ? 1 : share((x) => Math.abs(x - boundary) < s.ambiguousHalfWidthDb),
    leftDominantShare: boundary === null ? 0 : share((x) => x >= boundary + s.dominanceBeyondDb),
    rightDominantShare: boundary === null ? 0 : share((x) => x <= boundary - s.dominanceBeyondDb),
  });
}

function sideLevels(levels: Float64Array, s: InspectSettings): SideLevels {
  const floorDb = percentile(levels, s.noiseFloorPct, s.floorDb);
  const p99Db = percentile(levels, s.peakPct, s.floorDb);
  return Object.freeze({ floorDb, p99Db, peakAboveFloorDb: p99Db - floorDb });
}

function percentile(values: Float64Array, p: number, empty: number): number {
  if (values.length === 0) return empty;
  const sorted = Float64Array.from(values).sort();
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[i] ?? empty;
}

/** 1次元の2クラスの k-means（±initDb から始める）。片方のクラスが空になれば null */
export function twoMeans(d: readonly number[], initDb: number): { readonly hi: number; readonly lo: number } | null {
  let hi = initDb;
  let lo = -initDb;
  for (let it = 0; it < 100; it += 1) {
    const mid = (hi + lo) / 2;
    let sh = 0, nh = 0, sl = 0, nl = 0;
    for (const x of d) {
      if (x >= mid) { sh += x; nh += 1; } else { sl += x; nl += 1; }
    }
    if (nh === 0 || nl === 0) return null;
    const nextHi = sh / nh;
    const nextLo = sl / nl;
    if (Math.abs(nextHi - hi) < 1e-6 && Math.abs(nextLo - lo) < 1e-6) return { hi: nextHi, lo: nextLo };
    hi = nextHi;
    lo = nextLo;
  }
  return { hi, lo };
}

/** 判定の順：片側に話し声が無い → 左右が同じ → 2人 → それ以外は混ざったステレオ */
export function classify(
  m: StereoMetrics, t: InspectThresholds = INSPECT_THRESHOLDS, s: InspectSettings = INSPECT_SETTINGS,
): StereoVerdict {
  if (silentSides(m, t).length > 0) return 'one_side_silent';
  const dm = t.dualMono;
  if ((m.corr !== null && m.corr >= dm.minCorr) || m.sideVsSumDb <= dm.maxSideVsSumDb) return 'dual_mono';
  const ts = t.twoSpeakers;
  const two = m.corr !== null && m.corr <= ts.maxCorr
    && m.spacingDb >= ts.minSpacingDb
    && m.ambiguousShare <= ts.maxAmbiguous
    && m.leftDominantShare >= ts.minDominance
    && m.rightDominantShare >= ts.minDominance
    && m.activeFrames >= s.minActiveFrames;
  return two ? 'two_speakers' : 'mixed_stereo';
}

/**
 * 話し声の無い側（INSPECT_THRESHOLDS.oneSideSilent）。大きさがほぼ一定の側は大きさによらず、少しだけ変わる側は静かなときだけ。
 * 試作は「上位1%が床から15dB以内」だけで決めていたが、雑音の大きいマイクで話し声の入った側まで断っていたので、静かという条件を足した。
 * すると、一定の音（ハム・雑音・タイムコード）だけの側が大きいと話し声の無い側にならず、話し声の間にその側が「優勢」になって、
 * 1人の収録を2人の収録と取り違えた。そこで、ほぼ一定の側は大きさを見ないことにした
 * （どちらも2026-12-19の見直し。手順0の23のファイルの判定は変わらない）
 */
export function silentSides(m: StereoMetrics, t: InspectThresholds = INSPECT_THRESHOLDS): readonly ('L' | 'R')[] {
  const s = t.oneSideSilent;
  const quiet = (side: SideLevels, other: SideLevels) =>
    side.p99Db <= s.quietAbsoluteDb || side.p99Db <= other.p99Db - s.quietBelowOtherDb;
  const silent = (side: SideLevels, other: SideLevels) => side.peakAboveFloorDb <= s.flatWithinDb
    || (side.peakAboveFloorDb <= s.minPeakAboveFloorDb && quiet(side, other));
  return [
    ...(silent(m.left, m.right) ? ['L' as const] : []),
    ...(silent(m.right, m.left) ? ['R' as const] : []),
  ];
}
