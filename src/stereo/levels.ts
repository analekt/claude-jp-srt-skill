import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

/**
 * 左右それぞれの、10ms ごとの音量（dB）。話者の判定（かぶった声の見分け）の材料。
 * 計算は手順0bで凍結した規則（levels.mjs）と同じ：16kHz ステレオの float（ffmpeg の -ac 2 -ar 16000 -f f32le。
 * 左右が交互に並ぶ）の 160標本ごとの平均の電力を、前後2フレーム（端では短い窓）の5フレームで平均し（窓ごとに足し直す）、
 * 10*log10(max(平均, 1e-10))。ジョブでは ffmpeg の標準出力を少しずつ受け取って計算する（55分で 424MB あるので、
 * ディスクにも書かず、まとめてメモリにも持たない）
 */

export const LEVEL_SETTINGS = Object.freeze({
  sampleRate: 16_000,
  frameSec: 0.01,
  /** 1フレームの、1チャンネルの標本の数（16kHz の 10ms） */
  frameLen: 160,
  /** 電力を平らにするフレームの数（前後2フレームずつ、50ms） */
  smoothFrames: 5,
  /** 電力の下限（-100dB。デジタルの無音で log(0) にしない） */
  powerFloor: 1e-10,
});

/** フレームごとの左右の音量（dB）。L と R の長さはどちらも n */
export interface Levels {
  readonly L: Float64Array;
  readonly R: Float64Array;
  readonly frameSec: number;
  readonly n: number;
}

/** フレームごとの左右の平均の電力 */
export interface StereoPowers {
  readonly L: Float64Array;
  readonly R: Float64Array;
}

const CHANNELS = 2;
/** 1フレームの、左右を合わせたバイト数（float は4バイト） */
const STEREO_FRAME_BYTES = LEVEL_SETTINGS.frameLen * CHANNELS * 4;
/** levels.f64 の1フレームのバイト数（左右の Float64） */
export const LEVELS_FRAME_BYTES = 16;

/** 交互に並んだ標本の、チャンネル ch のフレームごとの平均の電力。足す順は凍結した規則（addFramePower）と同じ */
function channelPowers(samples: Float32Array, frames: number, ch: number): Float64Array {
  const len = LEVEL_SETTINGS.frameLen;
  const out = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let acc = 0;
    const base = f * len * CHANNELS + ch;
    for (let i = 0; i < len; i += 1) {
      const v = samples[base + CHANNELS * i] ?? 0;
      acc += v * v;
    }
    out[f] = acc / len;
  }
  return out;
}

/** 左右が交互に並んだ標本（ch0＝左、ch1＝右）の、フレームごとの平均の電力。1フレームに満たない端の標本は捨てる */
export function stereoFramePowers(samples: Float32Array): StereoPowers {
  const frames = Math.floor(samples.length / CHANNELS / LEVEL_SETTINGS.frameLen);
  return Object.freeze({ L: channelPowers(samples, frames, 0), R: channelPowers(samples, frames, 1) });
}

/** ffmpeg の標準出力（16kHz ステレオの f32le）を、かけらごとに受け取ってフレームごとの電力にする */
export interface StereoPowerStream {
  /** 届いたかけらを足す（どこで切れていてもよい） */
  readonly push: (chunk: Buffer) => void;
  /** ここまでのフレームの電力。最後の半端なフレームは捨てる */
  readonly finish: () => StereoPowers;
}

function concatPowers(parts: readonly Float64Array[], total: number): Float64Array {
  const out = new Float64Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function createStereoPowerStream(): StereoPowerStream {
  // かけらをまたぐフレームの残り。計算の途中の状態なので、この中だけで書き換える
  let rest: Buffer = Buffer.alloc(0);
  const parts: StereoPowers[] = [];
  let frames = 0;
  const push = (chunk: Buffer) => {
    const data = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    const whole = Math.floor(data.length / STEREO_FRAME_BYTES);
    if (whole > 0) {
      // 4バイトにそろった新しい領域に写す（かけらは半端な位置から始まることがある。Mac はリトルエンディアン）
      const samples = new Float32Array(whole * STEREO_FRAME_BYTES / 4);
      new Uint8Array(samples.buffer).set(data.subarray(0, whole * STEREO_FRAME_BYTES));
      parts.push(stereoFramePowers(samples));
      frames += whole;
    }
    rest = Buffer.from(data.subarray(whole * STEREO_FRAME_BYTES));
  };
  const finish = () => Object.freeze({
    L: concatPowers(parts.map((p) => p.L), frames),
    R: concatPowers(parts.map((p) => p.R), frames),
  });
  return Object.freeze({ push, finish });
}

/** 前後 smoothFrames/2 フレーム（端では短い窓）の電力の平均を dB にする。窓ごとに足し直す（凍結した規則と同じ丸め） */
export function smoothToDb(power: Float64Array): Float64Array {
  const half = Math.floor(LEVEL_SETTINGS.smoothFrames / 2);
  const out = new Float64Array(power.length);
  for (let f = 0; f < power.length; f += 1) {
    const a = Math.max(0, f - half);
    const b = Math.min(power.length - 1, f + half);
    let acc = 0;
    for (let k = a; k <= b; k += 1) acc += power[k] ?? 0;
    out[f] = 10 * Math.log10(Math.max(acc / (b - a + 1), LEVEL_SETTINGS.powerFloor));
  }
  return out;
}

/** 左右の電力から音量を作る。左右の短いほうにそろえてから平らにする */
export function levelsFromPowers(powerL: Float64Array, powerR: Float64Array): Levels {
  const n = Math.min(powerL.length, powerR.length);
  return Object.freeze({
    L: smoothToDb(powerL.subarray(0, n)),
    R: smoothToDb(powerR.subarray(0, n)),
    frameSec: LEVEL_SETTINGS.frameSec,
    n,
  });
}

/**
 * どれか1つでも数でない音量（NaN・無限大）があるか。元の音声に数でない標本（NaN・Inf）があると、
 * そのまわりのフレームの音量が数でなくなる（そのままでは話者を判定できない）
 */
export function hasNonFinite(levels: Pick<Levels, 'L' | 'R'>): boolean {
  return levels.L.some((v) => !Number.isFinite(v)) || levels.R.some((v) => !Number.isFinite(v));
}

/**
 * 音量を levels.f64 に書く：左の全フレーム、右の全フレームの順に Float64（リトルエンディアン）。
 * 書きかけ（part）に書いてから名前を変えるので、読む側が書きかけを見ることはない。数でない音量があれば書かない
 */
export async function writeLevels(path: string, levels: Levels, part = `${path}.${process.pid}.part`): Promise<void> {
  const { L, R, n } = levels;
  if (n < 1 || L.length !== n || R.length !== n) throw new Error(`音量の長さがそろっていません（n=${n}、左 ${L.length}、右 ${R.length}）`);
  if (hasNonFinite(levels)) throw new Error(`音量に数でない値（NaN・無限大）があるので、書きません（${basename(path)}）`);
  const buf = Buffer.alloc(n * LEVELS_FRAME_BYTES);
  for (let f = 0; f < n; f += 1) {
    buf.writeDoubleLE(L[f] ?? 0, f * 8);
    buf.writeDoubleLE(R[f] ?? 0, (n + f) * 8);
  }
  try {
    await writeFile(part, buf);
    await rename(part, path);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}

/**
 * levels.f64 を読む。frames は speakers.json に書いたフレームの数で、ファイルの大きさがちょうど frames*16 バイトでなければ
 * （途中で切れた・壊れた）例外。数でない値があっても例外
 */
export async function readLevels(path: string, frames: number): Promise<Levels> {
  const name = basename(path);
  if (!Number.isInteger(frames) || frames < 1) throw new Error(`音量のフレームの数が正しくありません（${frames}）`);
  const { size } = await stat(path);
  if (size !== frames * LEVELS_FRAME_BYTES) {
    throw new Error(`音量のファイルが壊れています（${name}、${size} バイト。${frames * LEVELS_FRAME_BYTES} バイトのはず）`);
  }
  const buf = await readFile(path);
  const L = new Float64Array(frames);
  const R = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    L[f] = buf.readDoubleLE(f * 8);
    R[f] = buf.readDoubleLE((frames + f) * 8);
    if (!Number.isFinite(L[f]) || !Number.isFinite(R[f])) {
      throw new Error(`音量のファイルが壊れています（${name} のフレーム ${f} が数ではありません）`);
    }
  }
  return Object.freeze({ L, R, frameSec: LEVEL_SETTINGS.frameSec, n: frames });
}
