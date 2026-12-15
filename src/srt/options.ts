import { PUNCTUATION_MODES, type PunctuationMode } from './punctuation.js';

/**
 * 字幕の組み方の設定（jsub.py の build・check の引数）。既定値は jsub と同じ。
 */
export interface BuildOptions {
  /** 1行の最大字数（全角＝1） */
  readonly width: number;
  /** 1枚の最大行数 */
  readonly lines: number;
  /** 1枚の最大秒数（分割の目安） */
  readonly maxDur: number;
  /** 最短の表示秒数 */
  readonly minDur: number;
  /** これより短い字幕は避ける（字数） */
  readonly minChars: number;
  /** この秒数以上の間では必ず字幕を切る */
  readonly hardGap: number;
  readonly softGap: number;
  /** 発話より早く出す秒数 */
  readonly lead: number;
  /** 発話の後に残す最大秒数 */
  readonly tail: number;
  /** 最短表示を確保するため、発話より前に出してよい最大秒数 */
  readonly maxEarly: number;
  /** 字幕どうしの最小のすき間（秒） */
  readonly gap: number;
  /** 指定するとフレームに吸着させる */
  readonly fps: number | null;
  /** check で使う、1秒あたりの字数の上限 */
  readonly maxCps: number;
  /**
   * 句読点の扱い（試作には無い）。無いときは keep で、試作と同じ SRT になる。
   * build_srt の既定（space）は、サービスとツールの側で決める
   */
  readonly punctuation?: PunctuationMode;
}

export const DEFAULT_BUILD_OPTIONS: BuildOptions = {
  width: 20,
  lines: 2,
  maxDur: 7.0,
  minDur: 1.0,
  minChars: 5,
  hardGap: 1.2,
  softGap: 0.4,
  lead: 0.0,
  tail: 0.5,
  maxEarly: 0.3,
  gap: 0.067,
  fps: null,
  maxCps: 10,
};

/**
 * 字幕を組めない設定を、組む前に止める。試作は確かめずに進み、字幕が0枚になったり止まらなくなったりする。
 * 組める設定での結果は試作と変わらない。
 */
export function assertBuildOptions(o: BuildOptions): void {
  if (!Number.isInteger(o.lines) || o.lines < 1) {
    throw new Error(`字幕の行数は1以上の整数にしてください: ${o.lines}`);
  }
  if (!(o.width >= 1)) throw new Error(`1行の字数は1以上にしてください: ${o.width}`);
  if (o.fps !== null && !(Number.isFinite(o.fps) && o.fps > 0)) {
    throw new Error(`フレームレートは0より大きい数にしてください: ${o.fps}`);
  }
  if (o.punctuation !== undefined && !PUNCTUATION_MODES.includes(o.punctuation)) {
    throw new Error(`句読点の扱いは ${PUNCTUATION_MODES.join(' か ')} にしてください: ${o.punctuation}`);
  }
}
