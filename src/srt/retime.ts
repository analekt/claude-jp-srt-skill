/**
 * 字幕の表示時間を整える（jsub.py の retime）。
 * 1) 前後に余韻をつける（隣の字幕の発話にはかからない）
 * 2) 最短表示時間：後ろに延ばす → 足りなければ前の字幕の余韻を削って前に延ばす
 * 3) fps があればフレームに吸着し、重なりを除く
 * 隣の字幕の値を順に書き換えながら決めるので、関数の中だけで使う作業用の配列で計算する。
 */
import type { RawCue } from './layout.js';
import type { BuildOptions } from './options.js';
import { pyMax, pyMin, roundHalfEven } from './py.js';

export interface TimedCue {
  readonly s: number;
  readonly e: number;
  readonly lines: readonly string[];
}

interface Work {
  s: number[];
  e: number[];
  readonly s0: readonly number[];
  readonly e0: readonly number[];
}

function addLinger(w: Work, o: BuildOptions): void {
  const n = w.s0.length;
  for (let k = 0; k < n; k++) {
    const nxt0 = k + 1 < n ? w.s0[k + 1]! : Infinity;
    w.s[k] = pyMax(k ? w.e[k - 1]! + o.gap : 0.0, w.s0[k]! - o.lead);
    w.e[k] = pyMax(w.e0[k]!, pyMin(nxt0 - o.lead - o.gap, w.e0[k]! + o.tail));
  }
}

function ensureMinDuration(w: Work, o: BuildOptions): void {
  const n = w.s0.length;
  for (let k = 0; k < n; k++) {
    const nxt = k + 1 < n ? w.s[k + 1]! : Infinity;
    if (w.e[k]! - w.s[k]! < o.minDur) w.e[k] = pyMax(w.e[k]!, pyMin(nxt - o.gap, w.s[k]! + o.minDur));
    if (w.e[k]! - w.s[k]! < o.minDur && k) {
      const ns = pyMax(w.e0[k - 1]! + o.gap, w.e[k]! - o.minDur, w.s0[k]! - o.maxEarly);
      if (ns < w.s[k]!) {
        w.s[k] = ns;
        w.e[k - 1] = pyMin(w.e[k - 1]!, ns - o.gap);
      }
    }
    w.e[k] = pyMax(w.e[k]!, w.s[k]! + 0.05);
  }
}

function snapToFrames(w: Work, fps: number): void {
  const n = w.s0.length;
  for (let k = 0; k < n; k++) {
    w.s[k] = roundHalfEven(w.s[k]! * fps) / fps;
    w.e[k] = pyMax(roundHalfEven(w.e[k]! * fps) / fps, w.s[k]! + 1 / fps);
  }
  for (let k = 0; k + 1 < n; k++) if (w.e[k]! > w.s[k + 1]!) w.e[k] = w.s[k + 1]!;
}

export function retime(cues: readonly RawCue[], o: BuildOptions): TimedCue[] {
  const w: Work = { s: cues.map((c) => c.s), e: cues.map((c) => c.e), s0: cues.map((c) => c.s), e0: cues.map((c) => c.e) };
  addLinger(w, o);
  ensureMinDuration(w, o);
  if (o.fps) snapToFrames(w, o.fps);
  return cues.map((c, k) => ({ s: w.s[k]!, e: w.e[k]!, lines: c.lines }));
}
