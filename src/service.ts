import { access, stat } from 'node:fs/promises';
import { locateBinary, type Config } from './config.js';
import { describeError, SrtError } from './errors.js';
import { hashFile, isJobId, makeJobId, settingsFor } from './jobId.js';
import { isProcessAlive } from './jobs/lock.js';
import { isTerminal, type JobRecord } from './jobs/record.js';
import type { JobRunner } from './jobs/runner.js';
import { resultFiles, type JobStore } from './jobs/store.js';
import { adopt, newJob, retry, withSource, type SourceStamp } from './jobs/transitions.js';
import { log } from './log.js';
import { assertFfmpegReady, assertHorizontal, probeMedia, type MediaInfo } from './media.js';
import { assertCliReady, assertModelReady } from './model.js';
import type { ModelProgress } from './modelMessages.js';
import { resolveInputPath } from './paths.js';
import { decideSplit } from './stereo/decide.js';
import { inspectStereo, type StereoInspection } from './stereo/inspect.js';
import { unreadableMessage } from './stereo/messages.js';
import type { SplitMode } from './stereo/split.js';
import { proposalView, startView, statusView, type SplitProposalView, type StartView, type StatusView } from './views.js';
import { createMacCheck } from './macSupport.js';

/** 本物の Mac を調べる（結果はプロセスのあいだ使い回す） */
const defaultMacCheck = createMacCheck();

export interface ServiceDeps {
  readonly config: Config;
  readonly store: JobStore;
  readonly runner: JobRunner;
  readonly pid: number;
  readonly now?: () => Date;
  /** サーバーが生きているか。本番では名簿（起動時刻つき）で判定する */
  readonly isAlive?: (pid: number) => Promise<boolean>;
  /** 初回にモデルをダウンロードするもの。無ければ（モデルのフォルダを指定されたとき）そろっていることを求める */
  readonly model?: ModelSource;
  /** この Mac で文字起こしができるかを確かめる（既定は本物の Mac を調べる。試験で差し替える） */
  readonly assertMac?: () => Promise<void>;
  /** 左右に1人ずつの2人の収録かを調べる（既定は stereo/inspect.ts。試験で差し替える） */
  readonly inspectStereo?: (file: string, media: MediaInfo, ffmpegPath: string, signal?: AbortSignal) => Promise<StereoInspection>;
}

/** service が使う、モデルのダウンロードの窓口（ModelDownloader） */
export interface ModelSource {
  isReady(): Promise<boolean>;
  assertFreeSpace(): Promise<void>;
  clearFailure(): void;
  progress(): Promise<ModelProgress>;
}

/** 受け付けたファイル（本当のパス・中身の情報・大きさと更新時刻・話者ごとに分けるか） */
interface Accepted {
  readonly path: string;
  readonly media: MediaInfo;
  readonly stamp: SourceStamp;
  readonly split: SplitMode;
}

const DEFAULT_WAIT_SEC = 45;
const MAX_WAIT_SEC = 50;
/** 50秒のうち2秒は、待ち終えてから返事を書くまでに残す（呼び出し全体を50秒以内にする） */
const WAIT_BUDGET_MS = 48_000;

/** transcribe_start と transcribe_status の中身（MCP の形には依らない） */
export class TranscribeService {
  private readonly now: () => Date;
  private readonly isAlive: (pid: number) => Promise<boolean>;

  constructor(private readonly deps: ServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.isAlive = deps.isAlive ?? (async (pid) => isProcessAlive(pid));
  }

  static clampWait(sec: number | undefined): number {
    if (sec === undefined || !Number.isFinite(sec)) return DEFAULT_WAIT_SEC;
    return Math.min(MAX_WAIT_SEC, Math.max(0, sec));
  }

  /** 実際に待つミリ秒（返事を書く時間を残して、48秒まで） */
  static waitMs(sec: number | undefined): number {
    return Math.min(TranscribeService.clampWait(sec) * 1000, WAIT_BUDGET_MS);
  }

  /**
   * 確かめて受け付けるだけで、重い処理（変換・文字起こし）は裏で進める。
   * split を省いて、左右に1人ずつの2人の収録と判定したときは、受け付けずに（ジョブを作らずに）
   * 話者ごとに分けるかを聞く返事を返す
   */
  async start(path: string, split?: SplitMode, signal?: AbortSignal): Promise<StartView | SplitProposalView> {
    const { config, store } = this.deps;
    // 動かない Mac なら、ffmpeg やモデル（4.3GB のダウンロード）を確かめる前に断る
    await (this.deps.assertMac ?? defaultMacCheck)();
    const real = await resolveInputPath(path, config.allowedDirs);
    // 起動したあとに brew install したかもしれないので、見つかっていなければ毎回探し直す
    const ffmpeg = locateBinary(config.ffmpegPath, config.binDirs);
    const ffprobe = locateBinary(config.ffprobePath, config.binDirs);
    await assertFfmpegReady(ffmpeg, ffprobe);
    const media = await probeMedia(real, ffprobe, signal);
    assertHorizontal(media);
    // 左右の判定は、ハッシュ（55分で数秒）やモデルの確かめ、ジョブの記録より前に行う（聞くだけなら何も残さない）
    const decision = decideSplit(split, await this.inspect(real, media, ffmpeg, split, signal));
    if (decision.kind === 'propose') return proposalView(real, media, decision.stereo);
    // 大きさと更新時刻は読む前に控える（読むあいだに書き換えられたら、処理の前に気づける）
    const info = await stat(real);
    const accepted = { path: real, media, stamp: { size: info.size, mtimeMs: info.mtimeMs }, split: decision.split };
    const jobId = makeJobId(await hashFile(real, signal), settingsFor(decision.split));
    const existing = await store.read(jobId);
    // 結果が残っていれば、モデルも空き容量も要らない
    const download = (await this.hasResult(existing)) ? null : await this.checkModel();
    const { rec, reused } = await this.reconcile(existing, jobId, accepted);
    return startView(rec, reused, download, decision.stereo);
  }

  /**
   * 左右に1人ずつの2人の収録かを調べる。split: "none" なら調べない（null）。
   * 調べられなかったとき、頼まれていなければ分けずに進める（null）。頼まれていれば unsupported_format。
   * 呼び出しの取り消しは、そのまま投げる
   */
  private async inspect(
    file: string, media: MediaInfo, ffmpeg: string, split: SplitMode | undefined, signal?: AbortSignal,
  ): Promise<StereoInspection | null> {
    if (split === 'none') return null;
    try {
      return await (this.deps.inspectStereo ?? inspectStereo)(file, media, ffmpeg, signal);
    } catch (e) {
      if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e;
      if (split === 'left_right') throw new SrtError('unsupported_format', unreadableMessage(describeError(e)));
      log.warn('左右に分かれた2人の収録かを調べられなかったので、話者ごとには分けずに進めます', e);
      return null;
    }
  }

  /**
   * 文字起こしのプログラムとモデルを確かめる。モデルをダウンロードするなら、その進み具合を返す（そろっていれば null）。
   * ダウンロードはエラーにしない：受け付けて、ジョブがそろうのを待つ（transcribe_status で進み具合を返す）
   */
  private async checkModel(): Promise<ModelProgress | null> {
    const { config, model } = this.deps;
    if (model === undefined) {
      await assertModelReady(config.modelDir, config.cliPath);
      return null;
    }
    await assertCliReady(config.cliPath);
    if (await model.isReady()) return null;
    await model.assertFreeSpace();
    model.clearFailure();
    return model.progress();
  }

  /**
   * 使い回せる結果（終わったジョブと、文字起こしの出力）が残っているか。
   * 話者ごとに分けるジョブは、左右の文字起こしと speakers.json がすべてそろっているとき
   */
  private async hasResult(rec: JobRecord | null): Promise<boolean> {
    if (rec === null || rec.state !== 'done') return false;
    const found = await Promise.all(resultFiles(rec, this.deps.store.paths(rec.jobId)).map(exists));
    return found.every(Boolean);
  }

  async status(jobId: string, waitSec?: number, signal?: AbortSignal): Promise<StatusView> {
    const { store, runner } = this.deps;
    // 待つ時間は呼ばれたときから数える（引き継ぎなどにかかった分も含めて、上限を超えない）
    const deadline = Date.now() + TranscribeService.waitMs(waitSec);
    const rec = isJobId(jobId) ? await store.read(jobId) : null;
    if (rec === null) {
      throw new SrtError('job_not_found', `受付番号 ${jobId} が見つかりません。transcribe_start からやり直してください`);
    }
    await this.take(jobId);
    const latest = (await runner.waitForTerminal(jobId, Math.max(0, deadline - Date.now()), signal)) ?? rec;
    const model = this.deps.model;
    // 待っているジョブはどれもモデルを待つ（列の先頭でなくても、ほかのサーバーのジョブでも）ので、進み具合を見せる
    const downloading = model !== undefined && latest.state === 'queued' && !(await model.isReady());
    return statusView(latest, {
      jobsAhead: runner.jobsAhead(jobId),
      waitingForLock: runner.isWaitingForLock(jobId),
      nowMs: this.now().getTime(),
      modelDownload: downloading ? await model.progress() : null,
    });
  }

  /** 起動時に、終わっていないのに持ち主のいないジョブを引き継ぐ。1件で失敗しても残りは続ける */
  async recover(): Promise<number> {
    let count = 0;
    for (const rec of await this.deps.store.list()) {
      if (isTerminal(rec.state)) continue;
      try {
        if ((await this.take(rec.jobId)) !== null) count += 1;
      } catch (e) {
        log.warn(`ジョブ ${rec.jobId} を引き継げませんでした`, e);
      }
    }
    if (count > 0) log.info(`途中で止まっていたジョブを ${count} 件引き継ぎました`);
    return count;
  }

  private async reconcile(
    existing: JobRecord | null, jobId: string, file: Accepted,
  ): Promise<{ rec: JobRecord; reused: boolean }> {
    const { store, runner, pid } = this.deps;
    if (existing === null) {
      const rec = await store.write(newJob({
        jobId, sourcePath: file.path, media: file.media, ownerPid: pid, now: this.now(), stamp: file.stamp, split: file.split,
      }));
      runner.enqueue(jobId);
      return { rec, reused: false };
    }
    const moved = (r: JobRecord) => withSource(r, file.path, file.stamp);
    if (await this.hasResult(existing)) {
      return { rec: sameSource(existing, file) ? existing : await store.write(moved(existing)), reused: true };
    }
    if (existing.state === 'done' || existing.state === 'failed') {
      const rec = await store.write(retry(moved(existing), pid));
      runner.enqueue(jobId);
      return { rec, reused: false };
    }
    // 動いているジョブの記録は、処理する側が書き換えている最中かもしれないので、引き継ぐとき以外は触らない
    return { rec: (await this.take(jobId, moved)) ?? existing, reused: true };
  }

  /**
   * 終わっていないのに誰も処理していないジョブ（持ち主が死んだ・持ち主なし・このサーバーの列から漏れた）を
   * このサーバーの列に入れる。読み直して確かめてから書く。引き継いだら新しい記録、そうでなければ null
   */
  private async take(jobId: string, change: (r: JobRecord) => JobRecord = (r) => r): Promise<JobRecord | null> {
    const { store, runner, pid } = this.deps;
    const latest = await store.read(jobId);
    if (latest === null || !(await this.isStranded(latest))) return null;
    const taken = await store.write(adopt(change(latest), pid));
    runner.enqueue(jobId);
    return taken;
  }

  private async isStranded(rec: JobRecord): Promise<boolean> {
    if (isTerminal(rec.state)) return false;
    if (rec.ownerPid === null) return true;
    if (rec.ownerPid === this.deps.pid) return this.deps.runner.jobsAhead(rec.jobId) === null;
    return !(await this.isAlive(rec.ownerPid));
  }
}

function sameSource(rec: JobRecord, file: Accepted): boolean {
  return rec.sourcePath === file.path && rec.sourceSize === file.stamp.size && rec.sourceMtimeMs === file.stamp.mtimeMs;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}
