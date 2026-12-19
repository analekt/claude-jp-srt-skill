import { describe, expect, it } from 'vitest';
import {
  classify, concatFrames, framesOf, INSPECT_SETTINGS, metrics, silentSides, windowPlan, type StereoMetrics,
} from '../../src/stereo/inspectMetrics.js';

const RATE = INSPECT_SETTINGS.sampleRate;

/** 決まった種から作る雑音（-1〜1）。試験のたびに同じ値になる */
function noise(seed: number, n: number): Float64Array {
  let x = seed >>> 0;
  return Float64Array.from({ length: n }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 31 - 1;
  });
}

/** 区間 [from, to)（全体に対する割合）だけ鳴る声。ほかは無音 */
function voice(seed: number, n: number, from: number, to: number, gain = 0.3): Float64Array {
  const src = noise(seed, n);
  return Float64Array.from(src, (v, i) => (i >= from * n && i < to * n ? gain * v : 0));
}

/** 左と右の波形から、16bit のステレオ（左右交互）を作る。どちらにも -80dB ほどの雑音を足す */
function stereo(left: Float64Array, right: Float64Array): Int16Array {
  const hissL = noise(91, left.length);
  const hissR = noise(92, left.length);
  const pcm = new Int16Array(left.length * 2);
  for (let i = 0; i < left.length; i += 1) {
    pcm[2 * i] = Math.round(32767 * Math.max(-1, Math.min(1, (left[i] ?? 0) + 1e-4 * (hissL[i] ?? 0))));
    pcm[2 * i + 1] = Math.round(32767 * Math.max(-1, Math.min(1, (right[i] ?? 0) + 1e-4 * (hissR[i] ?? 0))));
  }
  return pcm;
}

const mix = (a: Float64Array, ga: number, b: Float64Array, gb: number) => Float64Array.from(a, (v, i) => ga * v + gb * (b[i] ?? 0));
const verdictOf = (pcm: Int16Array) => classify(metrics(framesOf(pcm)));

describe('two-speaker detector on synthetic stereo', () => {
  const n = RATE * 10;
  // 左の人は 0〜40%、右の人は 50〜90% に話し、あいだは無音
  const a = voice(1, n, 0, 0.4);
  const b = voice(2, n, 0.5, 0.9);

  it('finds two speakers when each mic hears the other 15 dB lower', () => {
    const m = metrics(framesOf(stereo(mix(a, 1, b, 0.18), mix(b, 1, a, 0.18))));
    expect(classify(m)).toBe('two_speakers');
    expect(m.spacingDb).toBeCloseTo(29.8, 0);
    expect(m.corr).toBeLessThan(0.5);
    expect(m.leftDominantShare).toBeGreaterThan(0.4);
    expect(m.rightDominantShare).toBeGreaterThan(0.4);
  });

  it('calls the same sound on both sides dual_mono', () => {
    const both = mix(a, 1, b, 1);
    expect(verdictOf(stereo(both, both))).toBe('dual_mono');
  });

  it('calls a side with no sound one_side_silent', () => {
    expect(verdictOf(stereo(mix(a, 1, b, 1), new Float64Array(n)))).toBe('one_side_silent');
  });

  it('calls voices mixed into both sides mixed_stereo', () => {
    expect(verdictOf(stereo(mix(a, 0.7, b, 0.3), mix(a, 0.3, b, 0.7)))).toBe('mixed_stereo');
  });

  it('does not decide two speakers from too little sound (under 1 second)', () => {
    const short = RATE / 2;
    const sa = voice(3, short, 0, 0.4);
    const sb = voice(4, short, 0.5, 0.9);
    expect(verdictOf(stereo(mix(sa, 1, sb, 0.18), mix(sb, 1, sa, 0.18)))).toBe('mixed_stereo');
  });

  it('pools several windows into one judgement', () => {
    const one = framesOf(stereo(mix(a, 1, b, 0.18), mix(b, 1, a, 0.18)));
    const pooled = concatFrames([one, one, one]);
    expect(pooled.L.length).toBe(3 * one.L.length);
    expect(pooled.sums.n).toBe(3 * one.sums.n);
    expect(classify(metrics(pooled))).toBe('two_speakers');
  });
});

describe('classify', () => {
  const side = { floorDb: -80, p99Db: -20, peakAboveFloorDb: 60 };
  const base: StereoMetrics = {
    frames: 2000, activeFrames: 1500, corr: 0.05, sideVsSumDb: -3,
    left: side, right: side, spacingDb: 24, boundaryDb: 0,
    ambiguousShare: 0.1, leftDominantShare: 0.4, rightDominantShare: 0.4,
  };

  it('puts a silent side before everything else, then dual mono, then two speakers', () => {
    expect(classify(base)).toBe('two_speakers');
    expect(classify({ ...base, right: { floorDb: -100, p99Db: -100, peakAboveFloorDb: 0 }, corr: 0.99 })).toBe('one_side_silent');
    expect(classify({ ...base, corr: 0.95 })).toBe('dual_mono');
    expect(classify({ ...base, sideVsSumDb: -25 })).toBe('dual_mono');
  });

  it('needs every two-speaker condition', () => {
    expect(classify({ ...base, corr: 0.6 })).toBe('mixed_stereo');
    expect(classify({ ...base, corr: null })).toBe('mixed_stereo');
    expect(classify({ ...base, spacingDb: 14 })).toBe('mixed_stereo');
    expect(classify({ ...base, ambiguousShare: 0.4 })).toBe('mixed_stereo');
    expect(classify({ ...base, leftDominantShare: 0.02 })).toBe('mixed_stereo');
    expect(classify({ ...base, rightDominantShare: 0.02 })).toBe('mixed_stereo');
    expect(classify({ ...base, activeFrames: 99 })).toBe('mixed_stereo');
  });
});

describe('silentSides', () => {
  /** 上位1%の大きさと雑音の床（dBFS）から、片側の大きさを作る */
  const level = (p99Db: number, floorDb: number) => ({ p99Db, floorDb, peakAboveFloorDb: p99Db - floorDb });
  /** 手順0の55分の見本の左（話し声） */
  const speech = level(-15.5, -52.1);
  const two: StereoMetrics = {
    frames: 6000, activeFrames: 5000, corr: 0.3, sideVsSumDb: -0.5, left: speech, right: speech,
    spacingDb: 28.7, boundaryDb: 0, ambiguousShare: 0.04, leftDominantShare: 0.45, rightDominantShare: 0.45,
  };

  it('calls a side silent when it hardly changes and is far quieter than the other side', () => {
    // 手順0の材料：数値のゼロ、-70dBFS の雑音
    expect(silentSides({ ...two, right: level(-100, -100) })).toEqual(['R']);
    expect(silentSides({ ...two, right: level(-74.6, -75.3) })).toEqual(['R']);
    // 抜けたマイクの大きめの雑音（話し声より25dB小さい）
    expect(silentSides({ ...two, left: level(-45, -46), right: level(-20, -52) })).toEqual(['L']);
  });

  it('calls a side silent when it stays flat, however loud it is (hum, hiss or timecode on an unused input)', () => {
    // 1人の収録で、空いた側に一定の音だけが入ったもの（2回目の見直しで作った材料と同じ大きさ）。
    // 大きさの条件だけで決めると、話し声の間に一定の音の側が「優勢」になり、2人の収録と取り違える
    const talker = level(-20.6, -71.8);
    for (const flat of [level(-40, -40), level(-25, -25.3), level(-18, -18), level(-30, -35.5)]) {
      const m = { ...two, left: talker, right: flat };
      expect(silentSides(m)).toEqual(['R']);
      expect(classify(m)).toBe('one_side_silent');
    }
    // 床から6dBを超えて変わる側は、大きさの条件で決める（ここでは相手と同じくらい大きいので、無音としない）
    expect(silentSides({ ...two, left: talker, right: level(-30, -37) })).toEqual([]);
  });

  it('uses the loudness conditions for a side that changes a little: 20 dB below the other side, or -50 dBFS', () => {
    const talker = level(-21.1, -70.3);
    // 雑音の大きいマイクで、話し声の入った側（相手より6dB・14dB小さい）は無音としない
    const noisyQuieter = { ...two, left: talker, right: level(-27.1, -41.6) };
    expect(silentSides(noisyQuieter)).toEqual([]);
    expect(classify(noisyQuieter)).toBe('two_speakers');
    expect(silentSides({ ...two, left: talker, right: level(-35, -48) })).toEqual([]);
    // 相手より20dB以上小さければ無音
    expect(silentSides({ ...two, left: talker, right: level(-42, -54) })).toEqual(['R']);
    // 左右とも静かでも、-50dBFS より大きければ無音としない。-50dBFS 以下なら左右とも無音
    expect(silentSides({ ...two, left: level(-45, -58), right: level(-45, -58) })).toEqual([]);
    expect(silentSides({ ...two, left: level(-55, -65), right: level(-56, -66) })).toEqual(['L', 'R']);
  });

  it('does not call a loud side silent just because a steady noise keeps its floor high', () => {
    // 右のマイクだけ雑音が大きい2人の収録（見直しで作った材料と同じ大きさ）：右も左と同じくらい大きい
    const noisyRight = { ...two, left: level(-21.1, -70.3), right: level(-20.9, -35.4) };
    expect(silentSides(noisyRight)).toEqual([]);
    expect(classify(noisyRight)).toBe('two_speakers');
    // 左右とも雑音の大きい収録：無音ではなく、混ざったステレオとして注意つきで進める
    const noisyBoth = { ...two, left: level(-20.9, -35.5), right: level(-21.0, -35.4), corr: 0.29, spacingDb: 13.7, ambiguousShare: 0.3 };
    expect(silentSides(noisyBoth)).toEqual([]);
    expect(classify(noisyBoth)).toBe('mixed_stereo');
  });

  it('calls both sides silent when both are quiet in absolute terms', () => {
    expect(silentSides({ ...two, left: level(-100, -100), right: level(-100, -100) })).toEqual(['L', 'R']);
    expect(silentSides({ ...two, left: level(-62, -66), right: level(-63, -66) })).toEqual(['L', 'R']);
  });

  it('never calls a side with speech in it silent, however quiet the other side is', () => {
    expect(silentSides({ ...two, left: level(-15.5, -52.1), right: level(-74.6, -75.3) })).toEqual(['R']);
    expect(silentSides({ ...two, left: level(-40, -70), right: level(-100, -100) })).toEqual(['R']);
  });
});

describe('windowPlan', () => {
  it('reads 20 s at 20%, 50% and 80% of a long file', () => {
    expect(windowPlan(100)).toEqual([{ start: 20, dur: 20 }, { start: 50, dur: 20 }, { start: 80, dur: 20 }]);
    const starts = windowPlan(3316).map((w) => w.start);
    [663.2, 1658, 2652.8].forEach((want, i) => expect(starts[i]).toBeCloseTo(want, 6));
  });

  it('keeps every window inside the file and merges overlapping windows, so no sound is counted twice', () => {
    // 20%・50%・80% の区間 [6,26]・[10,30]・[10,30] は重なるので、1つの区間 [6,30] にする
    expect(windowPlan(30)).toEqual([{ start: 6, dur: 24 }]);
    // [13.8,33.8] と、重なる [34.5,54.5]・[49,69] をまとめた [34.5,69]
    const plan = windowPlan(69);
    expect(plan).toHaveLength(2);
    expect(plan[0]?.start).toBeCloseTo(13.8, 9);
    expect(plan[0]?.dur).toBeCloseTo(20, 9);
    expect(plan[1]?.start).toBeCloseTo(34.5, 9);
    expect(plan[1]?.dur).toBeCloseTo(34.5, 9);
  });

  it('never reads past the end, never overlaps, and covers every 20 s window (20-200 s)', () => {
    for (let d = 20.5; d <= 200; d += 0.5) {
      const plan = windowPlan(d);
      plan.forEach((w, i) => {
        expect(w.start).toBeGreaterThanOrEqual(0);
        expect(w.start + w.dur).toBeLessThanOrEqual(d + 1e-9);
        if (i > 0) expect(w.start).toBeGreaterThan((plan[i - 1]?.start ?? 0) + (plan[i - 1]?.dur ?? 0));
      });
      for (const p of INSPECT_SETTINGS.windowAt) {
        const start = Math.min(p * d, d - INSPECT_SETTINGS.windowSec);
        expect(plan.some((w) => w.start <= start + 1e-9 && start + INSPECT_SETTINGS.windowSec <= w.start + w.dur + 1e-9)).toBe(true);
      }
      expect(plan.reduce((acc, w) => acc + w.dur, 0)).toBeLessThanOrEqual(60 + 1e-9);
    }
  });

  it('reads a short file whole, once', () => {
    expect(windowPlan(13.8)).toEqual([{ start: 0, dur: 13.8 }]);
  });
});
