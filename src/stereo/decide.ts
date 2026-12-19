import { SrtError } from '../errors.js';
import type { StereoInspection } from './inspect.js';
import { MIXED_WARNING, refusalMessage, stereoReason, unreadableMessage } from './messages.js';
import type { SplitMode } from './split.js';

/** Claude に返す、左右の判定 */
export interface StereoNote {
  readonly verdict: StereoInspection['verdict'];
  /** 判定の理由（ユーザーに伝えられる短い説明） */
  readonly reason: string;
  /** 話者ごとに分けるが、うまく分けられないかもしれないときの注意。ほかは null */
  readonly warning: string | null;
}

/**
 * propose＝文字起こしを始めずに、話者ごとに分けるかをユーザーに聞く（ジョブは作らない）。
 * run＝split のとおりに文字起こしを受け付ける。stereo は話者ごとに分けるときだけ
 */
export type SplitDecision =
  | { readonly kind: 'propose'; readonly stereo: StereoNote }
  | { readonly kind: 'run'; readonly split: SplitMode; readonly stereo: StereoNote | null };

const NO_SPLIT: SplitDecision = Object.freeze({ kind: 'run', split: 'none', stereo: null });

/**
 * 頼まれた分け方（split）と左右の判定から、どう進めるかを決める。inspection は、調べなかったか調べられなかったとき null。
 * - 省いた（頼まれていない）：左右に1人ずつの2人の収録なら、始めずに聞く。ほかは今までどおり分けない
 * - "none"：分けない
 * - "left_right"（頼まれた）：ステレオでなければ not_stereo、左右が同じ音か片側に話し声が無ければ not_two_speakers。
 *   分かれ方がはっきりしなければ、注意を添えて分ける
 */
export function decideSplit(requested: SplitMode | undefined, inspection: StereoInspection | null): SplitDecision {
  if (requested === 'none') return NO_SPLIT;
  if (requested === undefined) {
    return inspection?.verdict === 'two_speakers' ? { kind: 'propose', stereo: note(inspection, null) } : NO_SPLIT;
  }
  if (inspection === null) {
    throw new SrtError('unsupported_format', unreadableMessage('左右の音量を調べられませんでした'));
  }
  switch (inspection.verdict) {
    case 'not_stereo':
      throw new SrtError('not_stereo', refusalMessage(inspection));
    case 'dual_mono':
    case 'one_side_silent':
      throw new SrtError('not_two_speakers', refusalMessage(inspection));
    case 'mixed_stereo':
      return { kind: 'run', split: 'left_right', stereo: note(inspection, MIXED_WARNING) };
    case 'two_speakers':
      return { kind: 'run', split: 'left_right', stereo: note(inspection, null) };
  }
}

function note(inspection: StereoInspection, warning: string | null): StereoNote {
  return { verdict: inspection.verdict, reason: stereoReason(inspection), warning };
}
