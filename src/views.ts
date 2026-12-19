import { formatDuration } from './format.js';
import type { MediaInfo } from './media.js';
import { estimateProgress } from './jobs/progress.js';
import type { JobRecord } from './jobs/record.js';
import { downloadAcceptedMessage, downloadPercent, downloadStatusMessage, type ModelProgress } from './modelMessages.js';
import type { StereoNote } from './stereo/decide.js';
import { PROPOSAL_MESSAGE, SPLIT_TIME_NOTE } from './stereo/messages.js';
import type { SplitMode } from './stereo/split.js';

export { formatDuration };

/** ツールが Claude に返す形（README の「ツール」に合わせて snake_case） */

export interface MediaView {
  readonly kind: 'audio' | 'video';
  readonly duration_sec: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly fps: number | null;
  readonly frame_rate: string | null;
  /** 1本目の音声のチャンネル数（分からなければ null） */
  readonly channels: number | null;
}

export interface StartView {
  readonly job_id: string;
  readonly state: JobRecord['state'];
  /** 同じ中身のジョブがすでにあり、それを使ったか */
  readonly reused: boolean;
  readonly source_path: string;
  readonly media: MediaView;
  /** 話者ごとに分けるか（left_right＝左右を別々に文字起こしする） */
  readonly split: SplitMode;
  /** 左右の判定。話者ごとに分けるときだけ（分けないときは null） */
  readonly stereo: StereoNote | null;
  /** 文字起こしの前に、初回のモデルのダウンロードがあるか */
  readonly model_download_required: boolean;
  readonly message: string;
}

/**
 * 文字起こしを始めずに、話者ごとに分けるかを聞く返事（split を省き、左右に1人ずつの2人の収録と判定したとき）。
 * ジョブは作らないので job_id は無い
 */
export interface SplitProposalView {
  readonly state: 'needs_split_choice';
  readonly source_path: string;
  readonly media: MediaView;
  readonly stereo: StereoNote;
  readonly message: string;
}

/** モデルのダウンロードの進み具合（transcribe_status）。ダウンロードを待っていなければ null */
export interface ModelDownloadView {
  readonly stage: ModelProgress['stage'];
  readonly downloaded_bytes: number;
  readonly total_bytes: number;
  /** 0〜99（確かめ終わるまで 100 にしない） */
  readonly percent: number;
  readonly remaining_sec: number | null;
  readonly retry_count: number;
}

export interface StatusView {
  readonly job_id: string;
  readonly state: JobRecord['state'];
  /** convert・transcribe。話者ごとに分けるジョブは convert・transcribe_left・transcribe_right */
  readonly phase: JobRecord['phase'];
  readonly split: SplitMode;
  readonly attempt: number;
  /** このジョブの前にある件数。ほかのサーバーが受け持っているときは null */
  readonly jobs_ahead: number | null;
  readonly waiting_for_other_transcription: boolean;
  readonly elapsed_sec: number | null;
  readonly progress_percent: number | null;
  readonly remaining_sec: number | null;
  /** 進み具合は経過時間からの見積もり（fluidaudiocli は途中経過を出さない） */
  readonly progress_estimated: true;
  readonly duration_sec: number;
  /** モデルのダウンロードを待っているときの進み具合。progress_percent・remaining_sec は文字起こしの値 */
  readonly model_download: ModelDownloadView | null;
  readonly message: string;
  readonly error: {
    readonly message: string;
    readonly exit_code: number | null;
    readonly stderr_tail: string;
    /** model_download_failed＝モデルのダウンロードの失敗。文字起こしの失敗では null */
    readonly code: string | null;
    /** transcribe_start をもう一度呼べば直る見込みがあるか。分からなければ null */
    readonly retryable: boolean | null;
  } | null;
}

export function mediaView(m: MediaInfo): MediaView {
  return {
    kind: m.kind, duration_sec: round1(m.durationSec), width: m.width, height: m.height, fps: m.fps, frame_rate: m.frameRate,
    channels: m.channels,
  };
}

type DownloadSize = Pick<ModelProgress, 'downloadedBytes' | 'totalBytes'>;

/**
 * download は、モデルがまだそろっていないときのダウンロードの進み具合（そろっていれば null）。
 * stereo は、話者ごとに分けるときの左右の判定（分けないときは null）
 */
export function startView(
  rec: JobRecord, reused: boolean, download: DownloadSize | null = null, stereo: StereoNote | null = null,
): StartView {
  const needsDownload = download !== null && rec.state !== 'done';
  return {
    job_id: rec.jobId,
    state: rec.state,
    reused,
    source_path: rec.sourcePath,
    media: mediaView(rec.media),
    split: rec.split,
    stereo,
    model_download_required: needsDownload,
    message: startMessage(rec, needsDownload ? download : null, stereo),
  };
}

export function proposalView(sourcePath: string, media: MediaInfo, stereo: StereoNote): SplitProposalView {
  return { state: 'needs_split_choice', source_path: sourcePath, media: mediaView(media), stereo, message: PROPOSAL_MESSAGE };
}

function startMessage(rec: JobRecord, download: DownloadSize | null, stereo: StereoNote | null): string {
  if (rec.split !== 'left_right') return monoStartMessage(rec, download);
  const warning = stereo?.warning ? `。注意：${stereo.warning}（ユーザーに伝えてください）` : '';
  if (rec.state === 'done') return `同じファイルの話者ごとの文字起こしが残っていたので、それを使います${warning}`;
  const head = download !== null
    ? `${downloadAcceptedMessage(rec.media.durationSec, download.downloadedBytes, download.totalBytes)}。話者ごとに分けるので、${SPLIT_TIME_NOTE}`
    : `話者ごとの文字起こしを受け付けました（音声 ${formatDuration(rec.media.durationSec)}。${SPLIT_TIME_NOTE}）。transcribe_status で終わるまで待ってください`;
  return `${head}${warning}`;
}

function monoStartMessage(rec: JobRecord, download: DownloadSize | null): string {
  if (rec.state === 'done') return '同じファイルの文字起こしが残っていたので、それを使います';
  if (download !== null) return downloadAcceptedMessage(rec.media.durationSec, download.downloadedBytes, download.totalBytes);
  return `文字起こしを受け付けました（音声 ${formatDuration(rec.media.durationSec)}）。transcribe_status で終わるまで待ってください`;
}

export interface StatusContext {
  readonly jobsAhead: number | null;
  readonly waitingForLock: boolean;
  readonly nowMs: number;
  /** モデルのダウンロードを待っているときの進み具合 */
  readonly modelDownload?: ModelProgress | null;
}

export function statusView(rec: JobRecord, ctx: StatusContext): StatusView {
  const progress = estimateProgress(rec, ctx.nowMs);
  const startedMs = rec.startedAt ? Date.parse(rec.startedAt) : null;
  const endMs = rec.finishedAt ? Date.parse(rec.finishedAt) : ctx.nowMs;
  return {
    job_id: rec.jobId,
    state: rec.state,
    phase: rec.phase,
    split: rec.split,
    attempt: rec.attempt,
    jobs_ahead: ctx.jobsAhead,
    waiting_for_other_transcription: ctx.waitingForLock,
    elapsed_sec: startedMs === null ? null : Math.round((endMs - startedMs) / 1000),
    progress_percent: progress.percent,
    remaining_sec: progress.remainingSec,
    progress_estimated: true,
    duration_sec: round1(rec.media.durationSec),
    model_download: downloadView(ctx.modelDownload ?? null),
    message: statusMessage(rec, ctx, progress.percent, progress.remainingSec),
    error: rec.error === null ? null : {
      message: rec.error.message,
      exit_code: rec.error.exitCode,
      stderr_tail: rec.error.stderrTail,
      code: rec.error.code ?? null,
      retryable: rec.error.retryable ?? null,
    },
  };
}

function statusMessage(rec: JobRecord, ctx: StatusContext, percent: number | null, remaining: number | null): string {
  switch (rec.state) {
    case 'queued':
      if (ctx.modelDownload) return downloadStatusMessage(ctx.modelDownload);
      if (ctx.waitingForLock) return 'このMacで別の文字起こしが動いているので、終わるのを待っています';
      if (ctx.jobsAhead !== null && ctx.jobsAhead > 0) return `待機中です（前に${ctx.jobsAhead}件）`;
      return '待機中です';
    case 'running':
      return runningMessage(rec, `約${percent ?? 0}%、残り約${formatDuration(remaining ?? 0)}の見積もり`);
    case 'done':
      return rec.split === 'left_right' ? '左右の文字起こしが終わりました' : '文字起こしが終わりました';
    case 'failed':
      return `文字起こしに失敗しました: ${rec.error?.message ?? '理由不明'}`;
  }
}

/** 実行中の文。estimate は「約X%、残り約Yの見積もり」 */
function runningMessage(rec: JobRecord, estimate: string): string {
  const split = rec.split === 'left_right';
  switch (rec.phase) {
    case 'convert':
      return split ? '音声を左右に分けて、文字起こし用に変換しています' : '音声を文字起こし用に変換しています';
    case 'transcribe_left':
      return `左の人の声を文字起こし中です（全体の${estimate}。このあと右の人の声も文字起こしします）`;
    case 'transcribe_right':
      return `右の人の声を文字起こし中です（全体の${estimate}）`;
    default:
      return `文字起こし中です（${estimate}）`;
  }
}

function downloadView(p: ModelProgress | null): ModelDownloadView | null {
  if (p === null) return null;
  return {
    stage: p.stage,
    downloaded_bytes: p.downloadedBytes,
    total_bytes: p.totalBytes,
    percent: downloadPercent(p.downloadedBytes, p.totalBytes),
    remaining_sec: p.remainingSec,
    retry_count: p.retryCount,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
