import { z } from 'zod';
import { MediaInfoSchema } from '../media.js';
import { SPLIT_MODES, type SplitMode } from '../stereo/split.js';

export const JobStateSchema = z.enum(['queued', 'running', 'done', 'failed']);
export type JobState = z.infer<typeof JobStateSchema>;

/**
 * 実行中の段階。convert＝ffmpeg で wav にする、transcribe＝fluidaudiocli で文字起こし。
 * 話者ごとに分けるジョブは、transcribe の代わりに transcribe_left（左）→ transcribe_right（右）と進む
 */
export const PhaseSchema = z.enum(['convert', 'transcribe', 'transcribe_left', 'transcribe_right']);
export type Phase = z.infer<typeof PhaseSchema>;

/**
 * 記録の版。話者ごとに分けるジョブだけ 2 にする。
 * v0.1.0 は版 1 しか読まないので、分けるジョブを分けない文字起こしとして引き継いでしまうことがない。
 * そのかわり v0.1.0 は、版 2 の記録を読むたびに「壊れたジョブの記録を無視します」と警告を出す（害はない）。
 * また v0.1.0 は、版 2 の記録の pid からは、このサーバーが落ちたあとに残った fluidaudiocli・ffmpeg を止められない。
 * ジョブのフォルダのファイルを引数に動いている、自分と同じパスの fluidaudiocli・ffmpeg を探して止める仕組み
 * （stopLeftoversUnder）はあるので、同じ fluidaudiocli を使う設定なら止まる。止まらないのは、2つのサーバーが
 * 別の fluidaudiocli を使うとき（Claude Desktop の拡張に入ったものと、ソースから動かすサーバーなど）。
 * そのときは、このサーバーが途中で落ちたあと、先にこのサーバーを起動し直す（README に書く）
 */
export function recordVersion(split: SplitMode): 1 | 2 {
  return split === 'left_right' ? 2 : 1;
}

export const JobErrorSchema = z.object({
  message: z.string(),
  exitCode: z.number().int().nullable(),
  stderrTail: z.string(),
  /** 失敗の種類（モデルのダウンロードなら model_download_failed）。文字起こしの失敗には無い */
  code: z.string().optional(),
  /** transcribe_start をもう一度呼べば直る見込みがあるか。分からないときは無い */
  retryable: z.boolean().optional(),
});
export type JobError = z.infer<typeof JobErrorSchema>;

/** ジョブのフォルダの job.json。ファイルから読むときは必ずこのスキーマで確かめる */
export const JobRecordSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  jobId: z.string(),
  sourcePath: z.string(),
  media: MediaInfoSchema,
  /** 話者ごとに分けるか。v0.1.0 の記録には無く、分けない（none）として読む */
  split: z.enum(SPLIT_MODES).default('none'),
  state: JobStateSchema,
  phase: PhaseSchema.nullable(),
  /** このジョブを受け持つサーバーのプロセス番号。死んでいたら別のサーバーが引き継ぐ */
  ownerPid: z.number().int().nullable(),
  /**
   * 動いている ffmpeg か fluidaudiocli のプロセス番号（プロセスグループの番号でもある）。
   * サーバーが強制終了されて子だけが残ったとき、引き継ぐ側がこれを止める
   */
  childPid: z.number().int().nullable().default(null),
  /** 受付のときのファイルの大きさと更新時刻。処理の直前に照らし、変わっていたら止める */
  sourceSize: z.number().nullable().default(null),
  sourceMtimeMs: z.number().nullable().default(null),
  attempt: z.number().int().min(1),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  phaseStartedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: JobErrorSchema.nullable(),
}).refine((r) => r.version === recordVersion(r.split), { message: '記録の版と、話者ごとに分けるかが合いません' });
export type JobRecord = Readonly<z.infer<typeof JobRecordSchema>>;

export function isTerminal(state: JobState): boolean {
  return state === 'done' || state === 'failed';
}
