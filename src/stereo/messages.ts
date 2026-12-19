import type { StereoInspection } from './inspect.js';
import type { Side } from './split.js';

/** 左右の判定について、Claude に返す文（ユーザーにそのまま伝えられる言い方にする） */

const SIDE_NAME: Readonly<Record<Side, string>> = { L: '左', R: '右' };

/** 分けられなかったときの続け方 */
const ONE_SRT = 'いつもどおり1つのSRTにするなら、split を "none" にして transcribe_start を呼び直してください';

/** 話者ごとに分けるが、左右の分かれ方がはっきりしないときの注意（ユーザーの決めたとおり、断らずに伝えて進める） */
export const MIXED_WARNING = '左右の声がはっきり分かれていないので、話者ごとにうまく分けられないかもしれません';

/** 左右を別々に文字起こしするので、時間は1人分の約2倍（手順0bの実測：55分の収録で15分24秒、モノラルの2.03倍） */
export const SPLIT_TIME_NOTE = '左右を別々に文字起こしするので、時間は1回分の約2倍かかります';

/**
 * split を省いて2人の収録を渡されたときの返事。結果が残っているかは調べずに聞く（ハッシュを計算する前に返すため）ので、
 * 前の会話で文字起こし済みのファイルでも、呼び直せばすぐ返ることを添える
 */
export const PROPOSAL_MESSAGE = '左と右に1人ずつ、2人の声が分かれて入った収録のようです。この呼び出しでは、まだ文字起こしを始めていません。'
  + `話者ごとに2つのSRTに分けるか（${SPLIT_TIME_NOTE}）をユーザーに聞き、`
  + '分けるなら split: "left_right"、分けないなら split: "none" を付けて、transcribe_start を呼び直してください。'
  + '同じファイルを同じ分け方で文字起こしした結果が残っていれば、呼び直すとすぐにその結果を返します';

type Judged = Pick<StereoInspection, 'verdict' | 'channels' | 'silentSides'>;

/** 判定の理由（短い説明） */
export function stereoReason(inspection: Judged): string {
  switch (inspection.verdict) {
    case 'two_speakers':
      return '左と右に、別々の人の声が分かれて入っています';
    case 'mixed_stereo':
      return '左右の音は違いますが、話者ごとにははっきり分かれていません';
    case 'dual_mono':
      return '左右がほぼ同じ音です（モノラルの音を左右に入れたものと見られます）';
    case 'one_side_silent':
      return `${silentText(inspection.silentSides)}話し声が入っていないようです（無音か、ほぼ一定の雑音だけです）`;
    case 'not_stereo':
      return channelText(inspection.channels);
  }
}

/** 話者ごとに分けられない理由と、1つのSRTにするときの呼び方 */
export function refusalMessage(inspection: Judged): string {
  return `${stereoReason(inspection)}。左右の話者ごとには分けられません。${ONE_SRT}`;
}

/** 左右の音量を読めなかったときの説明（cause は読めなかった理由） */
export function unreadableMessage(cause: string): string {
  return `${cause}。左右の話者ごとには分けられません。${ONE_SRT}`;
}

/**
 * 話し声の無い側を、助詞まで付けて返す（「右には」「左右とも」）。
 * 一定のハムやタイムコードだけの側も同じ判定になるので、「無音」とは言い切らない
 */
function silentText(sides: readonly Side[]): string {
  if (sides.length === 2) return '左右とも';
  const side = sides[0];
  return side === undefined ? '片側には' : `${SIDE_NAME[side]}には`;
}

function channelText(channels: number | null): string {
  if (channels === 1) return 'モノラル（1チャンネル）の音声です';
  if (channels === null) return '音声のチャンネル数が分かりません';
  return `${channels}チャンネルの音声で、左右2チャンネルのステレオではありません`;
}
