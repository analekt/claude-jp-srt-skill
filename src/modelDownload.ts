import { mkdir, statfs as fsStatfs, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describeError, SrtError } from './errors.js';
import type { JobError } from './jobs/record.js';
import { releaseLock, tryAcquireLock } from './jobs/lock.js';
import { log } from './log.js';
import { fetchOnce, type DownloadFailure, type FetchResult } from './modelFetch.js';
import { DEFAULT_MODEL_BASE_URL, MODEL_MANIFEST, type ModelFile } from './modelManifest.js';
import {
  downloadFailureMessage, formatGb, notEnoughSpaceMessage, type DownloadFailureInfo, type DownloadStage, type ModelProgress,
} from './modelMessages.js';

export type { ModelProgress } from './modelMessages.js';

/** ダウンロードの結果（PipelineOutcome と同じ形） */
export type ModelOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly aborted: true }
  | { readonly ok: false; readonly aborted: false; readonly error: JobError };

export interface DownloaderDeps {
  readonly modelDir: string;
  readonly homeDir: string;
  readonly pid: number;
  readonly isAlive?: (pid: number) => Promise<boolean>;
  readonly files?: readonly ModelFile[];
  readonly baseUrl?: string;
  readonly statfs?: (path: string) => Promise<{ readonly bavail: number; readonly bsize: number }>;
  /** これだけ何も届かなければ、つなぎ直す */
  readonly idleMs?: number;
  /** つなぎ直す前に待つ時間。尽きたら最後の値をくり返す */
  readonly retryDelaysMs?: readonly number[];
  /** 進まない試みがこれだけ続き、しかも minStallMs たったら諦める */
  readonly maxStalledAttempts?: number;
  /** 進まないまま、少なくともこれだけ待ってから諦める（短い回線の途切れで、何時間もかかるダウンロードを捨てない） */
  readonly minStallMs?: number;
  /** ほかのサーバーが取っているあいだ、確かめ直す間隔 */
  readonly pollMs?: number;
  /** 失敗を覚えておく時間（そのあいだに並んだジョブを、すぐ失敗にする） */
  readonly failureCacheMs?: number;
  /** 1ファイルで受け取ってよい量の下限（小さいファイルが、1回の大きすぎる応答で諦めないように） */
  readonly minFetchCapBytes?: number;
  /** 空き容量に残しておく余裕 */
  readonly spaceMarginBytes?: number;
  readonly now?: () => number;
}

const OK: ModelOutcome = Object.freeze({ ok: true });
const ABORTED: ModelOutcome = Object.freeze({ ok: false, aborted: true });
export const MODEL_DOWNLOAD_LOCK = 'model-download.lock';
/** 1ファイルで受け取ってよい量（ファイルの大きさの何倍まで）。超えたら、取り直しが終わらないとみて諦める */
const MAX_FETCH_FACTOR = 3;
/** 残り時間の見積もりに使う、直近の記録の長さと、見積もりを出すのに要る最短の間 */
const RATE_WINDOW_MS = 120_000;
const RATE_MIN_SPAN_MS = 10_000;

interface Sample {
  readonly atMs: number;
  readonly bytes: number;
}

/**
 * 初回に文字起こしのモデルをダウンロードする。17ファイルを小さい順に取り、1つずつ確かめて正式な名前にする。
 * そろったかはファイルの大きさで判断する（確かめる前は .part の名前なので、大きさが合えば確かめ済み）。
 * Mac の中で1台だけが取るように、ロックファイル（homeDir/model-download.lock）を使う。
 * 同じサーバーの中では、1本のダウンロードを共有する（ロックは自分の番号を「残りもの」とみなすため）
 */
export class ModelDownloader {
  private readonly files: readonly ModelFile[];
  private readonly totalBytes: number;
  private readonly now: () => number;
  private inflight: Promise<ModelOutcome> | null = null;
  private stage: DownloadStage = 'downloading';
  private retryCount = 0;
  private samples: readonly Sample[] = [];
  private lastFailure: { readonly atMs: number; readonly outcome: ModelOutcome } | null = null;

  constructor(private readonly deps: DownloaderDeps) {
    this.files = deps.files ?? MODEL_MANIFEST;
    this.totalBytes = this.files.reduce((sum, f) => sum + f.size, 0);
    this.now = deps.now ?? Date.now;
  }

  async isReady(): Promise<boolean> {
    const sizes = await Promise.all(this.files.map((f) => sizeOf(this.finalPath(f))));
    return this.files.every((f, i) => sizes[i] === f.size);
  }

  /** ディスクにある分（正式な名前のファイルか .part）。ほかのサーバーが取っていても数えられる */
  async downloadedBytes(): Promise<number> {
    const counts = await Promise.all(this.files.map(async (f) => {
      const size = (await sizeOf(this.finalPath(f))) ?? (await sizeOf(`${this.finalPath(f)}.part`)) ?? 0;
      return Math.min(size, f.size);
    }));
    return counts.reduce((a, b) => a + b, 0);
  }

  async progress(): Promise<ModelProgress> {
    const bytes = await this.downloadedBytes();
    const at = this.now();
    this.samples = [...this.samples.filter((s) => at - s.atMs <= RATE_WINDOW_MS), { atMs: at, bytes }];
    return {
      stage: await this.currentStage(),
      downloadedBytes: bytes,
      totalBytes: this.totalBytes,
      retryCount: this.retryCount,
      remainingSec: this.estimateRemaining(bytes),
    };
  }

  /** 残りを置くだけの空きが無ければ not_enough_space（ジョブを作る前に、transcribe_start で呼ぶ） */
  async assertFreeSpace(): Promise<void> {
    const { need, free } = await this.space();
    if (free < need) throw new SrtError('not_enough_space', notEnoughSpaceMessage(need, free));
  }

  /** transcribe_start がもう一度呼ばれたら、覚えていた失敗を忘れて取り直す */
  clearFailure(): void {
    this.lastFailure = null;
  }

  /** モデルがそろうまで待つ。取っていなければ取る */
  ensure(signal: AbortSignal): Promise<ModelOutcome> {
    const failed = this.lastFailure;
    if (failed !== null && this.now() - failed.atMs < (this.deps.failureCacheMs ?? 30_000)) {
      return Promise.resolve(failed.outcome);
    }
    this.inflight ??= this.run(signal).then((outcome) => {
      if (!outcome.ok && !outcome.aborted) this.lastFailure = { atMs: this.now(), outcome };
      return outcome;
    }).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * いまの段階。このサーバーで取っていなければ、ロックがあればほかのサーバーが取っている、
   * 無ければこれから取る（ジョブが並んだばかり）とみなす
   */
  private async currentStage(): Promise<DownloadStage> {
    if (this.inflight !== null) return this.stage;
    return (await sizeOf(join(this.deps.homeDir, MODEL_DOWNLOAD_LOCK))) === null ? 'downloading' : 'waiting_other';
  }

  private async run(signal: AbortSignal): Promise<ModelOutcome> {
    const lockFile = join(this.deps.homeDir, MODEL_DOWNLOAD_LOCK);
    // 新しく取りにいくので、前の試みで数えた回数は持ち越さない
    this.retryCount = 0;
    this.setStage('downloading');
    try {
      await mkdir(this.deps.homeDir, { recursive: true });
      while (!signal.aborted) {
        if (await this.isReady()) return OK;
        if (await tryAcquireLock(lockFile, this.deps.pid, { isAlive: this.deps.isAlive })) {
          try {
            return await this.downloadAll(signal);
          } finally {
            await releaseLock(lockFile, this.deps.pid);
          }
        }
        this.setStage('waiting_other');
        await sleep(this.deps.pollMs ?? 2_000, signal);
      }
      return ABORTED;
    } catch (e) {
      if (signal.aborted) return ABORTED;
      log.error('モデルのダウンロードで予期しないエラー', e);
      return failure(`文字起こしのモデルをダウンロードできませんでした（${describeError(e)}）`, describeError(e), false);
    }
  }

  private async downloadAll(signal: AbortSignal): Promise<ModelOutcome> {
    if (await this.isReady()) return OK;
    const { need, free } = await this.space();
    if (free < need) return this.fail({ kind: 'disk_full', needBytes: need - free }, `空き ${free} / 要る ${need}`);
    log.info(`文字起こしのモデルをダウンロードします（残り ${formatGb(this.totalBytes - (await this.downloadedBytes()))}）`);
    const order = [...this.files].sort((a, b) => a.size - b.size);
    for (const spec of order) {
      const outcome = await this.downloadOne(spec, signal);
      if (!outcome.ok) return outcome;
    }
    log.info('文字起こしのモデルがそろいました');
    return OK;
  }

  /**
   * 1ファイルを、取れるか諦めるまで取りにいく。諦めるのは次のどれか：
   * 2回壊れていた（途中の回線の途切れでは数え直さない）、ファイルの何倍も受け取った、
   * .part が伸びない試みが続き、しかも minStallMs たった
   */
  private async downloadOne(spec: ModelFile, signal: AbortSignal): Promise<ModelOutcome> {
    let stalled = 0;
    let stalledSinceMs = 0;
    let corrupt = 0;
    let received = 0;
    for (let attempt = 0; ; attempt += 1) {
      this.setStage('downloading');
      let got = 0;
      const result: FetchResult = await fetchOnce(spec, {
        modelDir: this.deps.modelDir,
        baseUrl: this.deps.baseUrl ?? DEFAULT_MODEL_BASE_URL,
        signal,
        idleMs: this.deps.idleMs ?? 30_000,
        onVerifying: () => this.setStage('verifying'),
        onData: (bytes) => { got += bytes; },
      });
      if (result.kind === 'done') return OK;
      if (result.kind === 'fatal') return this.fatal(result.failure, spec);
      received += got;
      if (result.corrupt) corrupt += 1;
      if (corrupt >= 2) return this.fail({ kind: 'corrupt', path: spec.path }, result.reason);
      const detail = `${result.reason} ${spec.path} 試み${attempt + 1}`;
      // .part が伸びては消される（位置の合わない応答など）のくり返しは、伸びた分を進んだと数えるので、受け取った量で止める
      if (received > Math.max(spec.size * MAX_FETCH_FACTOR, this.deps.minFetchCapBytes ?? 64 * 1024 * 1024)) {
        return this.fail({ kind: 'unstable', downloadedBytes: await this.downloadedBytes() }, `受け取りすぎ ${received} ${detail}`);
      }
      // 進んだと数えるのは .part が伸びたときだけ（短いページを受け取っただけでは数えない）
      if (result.progressed) {
        stalled = 0;
      } else {
        if (stalled === 0) stalledSinceMs = this.now();
        stalled += 1;
      }
      if (stalled >= (this.deps.maxStalledAttempts ?? 8) && this.now() - stalledSinceMs >= (this.deps.minStallMs ?? 600_000)) {
        return this.fail({ kind: 'network', downloadedBytes: await this.downloadedBytes() }, detail);
      }
      this.retryCount += 1;
      this.setStage('retrying');
      log.warn(`モデルのダウンロードをつなぎ直します（${detail}）`);
      // 待つ時間は、進まない試みが続いた数で伸ばす（進んだあとと、進まない1回目は、いちばん短い待ち）
      await sleep(this.retryDelay(Math.max(0, stalled - 1)), signal);
    }
  }

  private async fatal(f: DownloadFailure, spec: ModelFile): Promise<ModelOutcome> {
    if (f.kind === 'disk_full') {
      const { need, free } = await this.space();
      return this.fail({ kind: 'disk_full', needBytes: Math.max(0, need - free) }, `ENOSPC ${spec.path}`);
    }
    return this.fail(f, `${f.kind === 'http' ? `HTTP ${f.status}` : f.code} ${spec.path}`);
  }

  private fail(info: DownloadFailureInfo, detail: string): ModelOutcome {
    log.warn(`モデルのダウンロードに失敗しました（${detail}）`);
    return failure(downloadFailureMessage(info), detail, isRetryable(info));
  }

  private async space(): Promise<{ need: number; free: number }> {
    const fs = await (this.deps.statfs ?? fsStatfs)(this.deps.homeDir);
    const missing = this.totalBytes - (await this.downloadedBytes());
    return { need: missing + (this.deps.spaceMarginBytes ?? 512 * 1024 * 1024), free: fs.bavail * fs.bsize };
  }

  private estimateRemaining(bytes: number): number | null {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (first === undefined || last === undefined) return null;
    const spanMs = last.atMs - first.atMs;
    const gained = last.bytes - first.bytes;
    if (spanMs < RATE_MIN_SPAN_MS || gained <= 0) return null;
    const sec = (this.totalBytes - bytes) / (gained / (spanMs / 1000));
    return Math.ceil(sec / 10) * 10;
  }

  private retryDelay(step: number): number {
    const delays = this.deps.retryDelaysMs ?? [2_000, 4_000, 8_000, 16_000, 30_000];
    return delays[Math.min(step, delays.length - 1)] ?? 30_000;
  }

  private setStage(stage: DownloadStage): void {
    this.stage = stage;
  }

  private finalPath(f: ModelFile): string {
    return join(this.deps.modelDir, f.path);
  }
}

/** 失敗の種類を表す code（JobError.code）。transcribe_status の error.code に出る */
export const DOWNLOAD_FAILED_CODE = 'model_download_failed';

function failure(message: string, detail: string, retryable: boolean): ModelOutcome {
  return {
    ok: false, aborted: false,
    error: { message, exitCode: null, stderrTail: detail, code: DOWNLOAD_FAILED_CODE, retryable },
  };
}

/**
 * すぐ transcribe_start を呼び直せば直る見込みがあるか。回線の途切れと壊れたファイルは、続きから・最初から取り直せる。
 * 空き容量・書き込めないフォルダー・配布元の拒否は、ユーザーが何かするか時間をおくまで直らない
 */
function isRetryable(info: DownloadFailureInfo): boolean {
  return info.kind === 'network' || info.kind === 'corrupt' || info.kind === 'unstable';
}

async function sizeOf(path: string): Promise<number | null> {
  return stat(path).then((s) => s.size, () => null);
}

/** 待つ。取り消されたら AbortError */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve();
    };
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}
