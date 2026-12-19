/**
 * 声のかぶり（相手の声が自分のマイクに入ったもの）を見分ける規則の型。
 * 規則は、調査で凍結した参照実装 filter-final（drop の形）をそのまま移したもの。
 */
import type { Side } from '../split.js';

/** 左右の音量（10 ms ごとの dB。50 ms でならしたもの）。L[f]・R[f] が f 番目のフレーム。作るのは levels.ts */
export type { Levels } from '../levels.js';

/** 文字起こしの単語の行1つ */
export interface Token {
  /** その側での番号（0 から） */
  readonly i: number;
  readonly start: number;
  /** 終了。開始より前なら開始にそろえる */
  readonly end: number;
  readonly text: string;
  /** 元の行（そのまま） */
  readonly line: string;
  /** 照合に使う文字（NFKC・小文字・句読点と空白を除く） */
  readonly norm: readonly string[];
}

/** 第1段の分類 */
export type FirstClass = 'own' | 'bleed' | 'amb' | 'no_level';

/** 残す・落とす理由 */
export type Reason =
  | 'own'
  | 'bleed'
  | 'amb_near_own'
  | 'amb_near_bleed'
  | 'amb_mid_own'
  | 'amb_mid_bleed'
  | 'no_level_keep'
  | 'xmatch_drop'
  | 'restored';

/** 側ごとの閾値（自分 − 相手の dB。midX は MID をその側の向きで表したもの） */
export interface SideThresholds {
  readonly midX: number;
  readonly own: number;
  readonly bleed: number;
}

/** 第1段の行 */
export interface FirstRow {
  readonly tok: Token;
  /** 自分 − 相手の dB。音量の無いところの単語は null */
  readonly diff: number | null;
  readonly cls: FirstClass;
  /** 句の番号（0.3 秒以上の間で区切る） */
  readonly phrase: number;
  readonly reason: Reason;
}

/** 移った語を戻したときの印 */
export interface RestoreNote {
  readonly side: Side;
  readonly island: readonly number[];
  readonly with: string;
}

/** 最後の行（第1段の行に、後の段の判定を足したもの） */
export interface FinalRow extends FirstRow {
  /** 両側とも強い長い連なりで、両方に残した（同じ言葉が両方の字幕に出るかもしれない） */
  readonly overlap: boolean;
  readonly prevReason?: Reason;
  readonly dropRule?: string;
  readonly against?: readonly number[];
  readonly restore?: RestoreNote;
}

/** 外に返す1単語の判定（参照実装の all.json の1行と同じ項目・同じ値。diff は小数2桁） */
export interface BleedRow {
  readonly i: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly diff: number | null;
  readonly firstPass: FirstClass;
  readonly phrase: number;
  readonly reason: Reason;
  readonly prevReason?: Reason;
  readonly dropRule?: string;
  readonly overlap: boolean;
  readonly kept: boolean;
  readonly against?: readonly number[];
  readonly restore?: RestoreNote;
}

export type PerSide<T> = { readonly [S in Side]: T };
