import type { MediaInfo } from '../media.js';
import type { SplitMode } from '../stereo/split.js';
import { recordVersion, type JobError, type JobRecord, type Phase } from './record.js';

/** ジョブの記録を変える関数。どれも元の記録は変えず、新しい記録を返す */

/** 受付のときのファイルの大きさと更新時刻 */
export interface SourceStamp {
  readonly size: number;
  readonly mtimeMs: number;
}

export interface NewJobInput {
  readonly jobId: string;
  readonly sourcePath: string;
  readonly media: MediaInfo;
  readonly ownerPid: number;
  readonly now: Date;
  readonly stamp?: SourceStamp;
  /** 話者ごとに分けるか（省略すると分けない） */
  readonly split?: SplitMode;
}

export function newJob(input: NewJobInput): JobRecord {
  const split = input.split ?? 'none';
  return Object.freeze({
    version: recordVersion(split),
    jobId: input.jobId,
    sourcePath: input.sourcePath,
    media: input.media,
    split,
    state: 'queued',
    phase: null,
    ownerPid: input.ownerPid,
    childPid: null,
    sourceSize: input.stamp?.size ?? null,
    sourceMtimeMs: input.stamp?.mtimeMs ?? null,
    attempt: 1,
    createdAt: input.now.toISOString(),
    startedAt: null,
    phaseStartedAt: null,
    finishedAt: null,
    error: null,
  });
}

export function enterPhase(rec: JobRecord, phase: Phase, now: Date): JobRecord {
  const at = now.toISOString();
  return Object.freeze({ ...rec, state: 'running', phase, startedAt: rec.startedAt ?? at, phaseStartedAt: at });
}

/** 動いている子プロセスの番号を覚える（null で忘れる） */
export function withChild(rec: JobRecord, childPid: number | null): JobRecord {
  return Object.freeze({ ...rec, childPid });
}

export function finish(rec: JobRecord, now: Date): JobRecord {
  return Object.freeze({ ...rec, state: 'done', phase: null, childPid: null, finishedAt: now.toISOString(), error: null });
}

export function fail(rec: JobRecord, error: JobError, now: Date): JobRecord {
  return Object.freeze({ ...rec, state: 'failed', phase: null, childPid: null, finishedAt: now.toISOString(), error });
}

/** 失敗したジョブを、新しい試みとして待機に戻す */
export function retry(rec: JobRecord, ownerPid: number): JobRecord {
  return Object.freeze({ ...reset(rec), ownerPid, attempt: rec.attempt + 1 });
}

/**
 * 持ち主のサーバーが終わったジョブを待機に戻す（ownerPid＝引き継ぐサーバー。null は持ち主なし）。
 * childPid は残す：引き継いだ側が、残っている子プロセスを止めるのに使う
 */
export function adopt(rec: JobRecord, ownerPid: number | null): JobRecord {
  return Object.freeze({ ...reset(rec), ownerPid });
}

/** ファイルの今の場所と、大きさ・更新時刻を覚え直す */
export function withSource(rec: JobRecord, sourcePath: string, stamp?: SourceStamp): JobRecord {
  return Object.freeze({
    ...rec,
    sourcePath,
    sourceSize: stamp?.size ?? rec.sourceSize,
    sourceMtimeMs: stamp?.mtimeMs ?? rec.sourceMtimeMs,
  });
}

function reset(rec: JobRecord): JobRecord {
  return { ...rec, state: 'queued', phase: null, startedAt: null, phaseStartedAt: null, finishedAt: null, error: null };
}
