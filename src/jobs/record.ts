import { z } from 'zod';
import { MediaInfoSchema } from '../media.js';

export const JobStateSchema = z.enum(['queued', 'running', 'done', 'failed']);
export type JobState = z.infer<typeof JobStateSchema>;

/** 実行中の段階。convert＝ffmpeg で wav にする、transcribe＝fluidaudiocli で文字起こし */
export const PhaseSchema = z.enum(['convert', 'transcribe']);
export type Phase = z.infer<typeof PhaseSchema>;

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
  version: z.literal(1),
  jobId: z.string(),
  sourcePath: z.string(),
  media: MediaInfoSchema,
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
});
export type JobRecord = Readonly<z.infer<typeof JobRecordSchema>>;

export function isTerminal(state: JobState): boolean {
  return state === 'done' || state === 'failed';
}
