/**
 * 声のかぶりを見分ける規則の定数。調査で凍結した値（filter-final, 2026-12-18）で、収録ごとに変えない。
 * 値を変えたら BLEED_RULE_VERSION も変える（読み込んだ結果の覚え書きが古いものとして扱われる）。
 */

/** 規則の版。結果を覚えておくときの鍵に入れる */
export const BLEED_RULE_VERSION = 'filter-final-2026-12-18';

export const BLEED_CONFIG = Object.freeze({
  // --- 較正（録音ごとに自動） ---
  /** 有効なフレーム：L か R が、そのチャンネルの p99 から 30 dB 以内 */
  activeBelowP99Db: 30,
  histMinDb: -40,
  histMaxDb: 40,
  histBinDb: 0.5,
  /** L−R のヒストグラムをならすガウスの幅 */
  histSmoothSigmaDb: 1.0,
  /** 2つの山はこれ以上離れていること */
  minHumpSepDb: 8,
  /** 自分の声：差が MID（自分の向き）＋ 3 dB 以上 */
  ownMarginDb: 3,
  /** 正規分布の 90 パーセンタイルの z */
  bleedP90Z: 1.2816,
  /** かぶりの閾値 = 相手の山の P90（MID の向き）＋ 1.5 dB */
  bleedAboveP90Db: 1.5,
  /** 半正規分布：|x − 中心| の中央値 = 0.6745 σ */
  madToSigma: 1 / 0.6745,

  // --- 単語ごと ---
  /** 単語の前後に足す幅（秒） */
  tokenPadSec: 0.06,
  /** 句を区切る間（秒） */
  phraseGapSec: 0.3,

  // --- 3文字の照合 ---
  xmatchN: 3,
  xmatchWindowSec: 0.6,
  xmatchWeakerDb: 3,

  // --- 島の規則 ---
  /** 2つの字が「同じとき」とみなす中心時刻の差（秒。ちょうどの値も含む） */
  islandTolSec: 0.3,
  /** これ以上の字数の連なりは長い（続けて話している） */
  islandLongChars: 10,
  /** 単語の字のうち、この割合以上がそろえば写し */
  islandMatchShare: 0.5,
  /** そろった字は、両側で続く2字以上のかたまりの中だけ数える */
  islandMinBlock: 2,

  // --- 移った語を戻す ---
  restoreIslandMaxChars: 2,
  restoreLongRunChars: 3,
  restoreWindowSec: 0.3,
});

/** 時刻の比べ方のゆとり（時刻は 10〜80 ms の格子に乗るので、ちょうど同じ値がよく出る） */
export const EPS = 1e-6;

/** 小数2桁に丸める（参照実装と同じく、半分は切り上げ） */
export const round2 = (x: number): number => Math.round(x * 100) / 100;
