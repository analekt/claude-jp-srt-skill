/**
 * ツールが Claude に返すエラーの種類。一覧と意味は README の「ツール」にある。主なものの補足：
 * ffmpeg_not_found は、ffmpeg・ffprobe が見つからないとき（拡張には同梱せず、各自で入れる）。
 * not_enough_space は、モデルをダウンロードする空き容量が無いとき（transcribe_start がジョブを作る前に投げる）。
 * unsupported_mac は、Apple Siliconで macOS 14 以降の Mac でないとき（transcribe_start が最初に確かめる。拡張のマニフェストでは CPU を指定できない）。
 * permission_denied は、macOS がファイルを読むのを止めたとき（デスクトップ・書類・外付けなどの確認で「許可しない」を押したときなど）。
 * モデルのダウンロード中はエラーにしない（受け付けて、transcribe_status で進み具合を返す）。
 * job_not_done は、文字起こしが終わっていないのに get_text・build_srt を呼んだとき。
 * not_stereo は、左右の話者ごとに分けるよう頼まれた（split: "left_right"）のに、音声が左右2チャンネルのステレオでないとき（モノラル、5.1チャンネルなど）。
 * not_two_speakers は、ステレオだが左右に1人ずつではないとき（左右がほぼ同じ音か、片側に話し声が無い）。
 * not_stereo と not_two_speakers は、ふつうはジョブを作る前に投げる。not_two_speakers だけは、文字起こしのあとで
 * get_text・build_srt が左右の音量の較正（2人の声の大きさの山）に失敗したときにも投げる。
 * どちらのときも、Claude は理由をユーザーに伝え、いつもどおり1つのSRTを作るか聞く
 */
export const ERROR_CODES = [
  'path_not_allowed',
  'file_not_found',
  'unsupported_format',
  'vertical_video',
  'not_stereo',
  'not_two_speakers',
  'model_not_ready',
  'ffmpeg_not_found',
  'not_enough_space',
  'permission_denied',
  'unsupported_mac',
  'job_not_found',
  'job_not_done',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class SrtError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'SrtError';
    this.code = code;
  }
}

export function isSrtError(e: unknown): e is SrtError {
  return e instanceof SrtError;
}

/** 例外から人が読める説明を取り出す */
export function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
