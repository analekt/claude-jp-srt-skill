import { EventEmitter } from 'node:events';
import { access, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { locateBinary, type Config } from '../config.js';
import { describeError } from '../errors.js';
import { log } from '../log.js';
import type { ModelOutcome } from '../modelDownload.js';
import type { SplitMode } from '../stereo/split.js';
import { killLeftover, removeStaleParts, stopLeftoversUnder } from './leftover.js';
import { isProcessAlive, releaseLock, tryAcquireLock } from './lock.js';
import { runPipeline } from './pipeline.js';
import type { PhaseTimeouts, PipelineOutcome } from './pipelineSteps.js';
import { isTerminal, type JobRecord } from './record.js';
import { runStereoPipeline } from './stereoPipeline.js';
import { resultFiles, type JobStore } from './store.js';
import { adopt, enterPhase, fail, finish, withChild } from './transitions.js';

export interface RunnerDeps {
  readonly store: JobStore;
  readonly config: Pick<Config, 'ffmpegPath' | 'binDirs' | 'cliPath' | 'modelDir' | 'allowedDirs'>;
  readonly pid: number;
  readonly lockFile: string;
  /** ほかのサーバーがロックを持っているとき、取り直すまでの間隔 */
  readonly lockRetryMs?: number;
  readonly now?: () => Date;
  /** サーバーが生きているか。本番では名簿（起動時刻つき）で判定する */
  readonly isAlive?: (pid: number) => Promise<boolean>;
  /** 段階ごとの時間切れ。省略すると音声の長さから決める */
  readonly timeouts?: PhaseTimeouts;
  /** モデルを初回にダウンロードするもの。無ければ（モデルのフォルダを指定されたとき）待たない */
  readonly model?: { ensure(signal: AbortSignal): Promise<ModelOutcome> };
}

/** ほかのサーバーが記録を変えたことに気づくための読み直しの間隔 */
const RECHECK_MS = 1_000;
const DEFAULT_LOCK_RETRY_MS = 2_000;
const READ_RETRY_MS = 100;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * このサーバーが受け持つジョブを、1件ずつ順に処理する。
 * 同時に1件の制約はロックファイルで Mac 全体にかける。
 */
export class JobRunner {
  private queue: readonly string[] = [];
  private running = false;
  private loopPromise: Promise<void> = Promise.resolve();
  private lockWaitJob: string | null = null;
  private modelWaitJob: string | null = null;
  /** いま処理しているジョブと、その最中にもう一度並べられたか */
  private current: string | null = null;
  private runAgain = false;
  /** 記録の書き込みを1本の列にする（子の番号の記録が、段階の記録を上書きしないように） */
  private writes: Promise<unknown> = Promise.resolve();
  private readonly abort = new AbortController();
  private readonly events = new EventEmitter();
  private readonly now: () => Date;
  private readonly isAlive: (pid: number) => Promise<boolean>;

  constructor(private readonly deps: RunnerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.isAlive = deps.isAlive ?? (async (pid) => isProcessAlive(pid));
    this.events.setMaxListeners(0);
  }

  enqueue(jobId: string): void {
    if (this.abort.signal.aborted) return;
    if (this.current === jobId) {
      // 終わりかけの試みのあとで、受け付け直した分をもう一度処理する
      this.runAgain = true;
      return;
    }
    if (this.queue.includes(jobId)) return;
    this.queue = [...this.queue, jobId];
    // running は loop の終わりで同期に戻すので、終わりかけの loop に置き去りにされることがない
    if (!this.running) {
      this.running = true;
      this.loopPromise = this.loop();
    }
  }

  /** このジョブの前にある件数（0＝次か実行中）。このサーバーの列に無ければ null */
  jobsAhead(jobId: string): number | null {
    const i = this.queue.indexOf(jobId);
    return i < 0 ? null : i;
  }

  isWaitingForLock(jobId: string): boolean {
    return this.lockWaitJob === jobId;
  }

  /** このジョブが、モデルのダウンロードを待っているか */
  isWaitingForModel(jobId: string): boolean {
    return this.modelWaitJob === jobId;
  }

  onChange(listener: (jobId: string) => void): () => void {
    this.events.on('change', listener);
    return () => this.events.off('change', listener);
  }

  /** 完了か失敗になるか、timeoutMs が過ぎるか、signal で取り消されるまで待ち、そのときの記録を返す */
  async waitForTerminal(jobId: string, timeoutMs: number, signal?: AbortSignal): Promise<JobRecord | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rec = await this.deps.store.read(jobId);
      const left = deadline - Date.now();
      if (rec === null || isTerminal(rec.state) || left <= 0 || signal?.aborted) return rec;
      await this.wake(jobId, Math.min(RECHECK_MS, left), signal);
    }
  }

  async shutdown(): Promise<void> {
    this.abort.abort();
    await this.loopPromise;
  }

  private async loop(): Promise<void> {
    try {
      while (this.queue.length > 0 && !this.abort.signal.aborted) {
        const jobId = this.queue[0] as string;
        this.current = jobId;
        this.runAgain = false;
        try {
          await this.runOne(jobId);
        } catch (e) {
          log.error(`ジョブ ${jobId} の処理中に予期しないエラー`, e);
          await this.failUnexpected(jobId, e);
        }
        const rest = this.queue.filter((id) => id !== jobId);
        this.queue = this.runAgain ? [...rest, jobId] : rest;
        this.current = null;
        this.runAgain = false;
        this.emit(jobId);
      }
    } finally {
      this.running = false;
    }
  }

  private async runOne(jobId: string): Promise<void> {
    const { store, pid, lockFile } = this.deps;
    if (!this.isMine(await store.read(jobId))) return;
    // ダウンロードは文字起こしのロックの外で待つ（数十分かかっても、ほかのサーバーの文字起こしを止めない）
    if (!(await this.waitForModel(jobId))) return;
    if (!(await this.acquireLock(jobId))) return;
    try {
      // ロックを待つあいだに、ほかのサーバーが引き継いだかもしれないので読み直す
      const rec = await store.read(jobId);
      if (rec === null || !this.isMine(rec)) return;
      await this.process(rec);
    } finally {
      await releaseLock(lockFile, pid);
    }
  }

  private async process(start: JobRecord): Promise<void> {
    const { store } = this.deps;
    const jobId = start.jobId;
    const paths = store.paths(jobId);
    // 強制終了したサーバーなどが残した子と書きかけを片付けてから始める。止められなければ2本目は動かさない
    if (!(await this.stopLeftovers())) {
      throw new Error('前の文字起こしを止められませんでした。しばらくしてから transcribe_start でやり直してください');
    }
    await removeStaleParts(paths.dir);
    const rec = start.childPid === null ? start : await this.update(jobId, (r) => withChild(r, null));
    if (rec === null) return;

    const lost = new AbortController();
    // 話者ごとに分けるジョブは、左右を別々に文字起こしする（どちらも同じロックの中で続けて行う）
    const pipeline = rec.split === 'left_right' ? runStereoPipeline : runPipeline;
    const outcome = await pipeline(rec, paths, {
      config: this.deps.config,
      signal: AbortSignal.any([this.abort.signal, lost.signal]),
      timeouts: this.deps.timeouts,
      onPhase: async (phase) => {
        if ((await this.update(jobId, (r) => enterPhase(r, phase, this.now()))) === null) lost.abort();
        this.emit(jobId);
      },
      onChild: async (child) => {
        if ((await this.update(jobId, (r) => withChild(r, child))) === null) lost.abort();
      },
    });
    await this.settle(jobId, outcome, lost.signal.aborted);
  }

  /** 結果を記録に書く。ほかのサーバーに引き継がれていたら書かない */
  private async settle(jobId: string, outcome: PipelineOutcome, lost: boolean): Promise<void> {
    if (outcome.ok) {
      await this.update(jobId, (r) => finish(r, this.now()));
    } else if (outcome.aborted) {
      // サーバーを止めるときは、持ち主なしで待機に戻す（次に起動したサーバーが続ける）
      if (!lost) await this.update(jobId, (r) => adopt(withChild(r, null), null));
    } else {
      log.warn(`ジョブ ${jobId} が失敗しました: ${outcome.error.message}`);
      await this.update(jobId, (r) => fail(r, outcome.error, this.now()));
    }
  }

  /**
   * 思わぬ例外で止まったジョブを、失敗として記録する。ただし結果（cohere_raw.txt。話者ごとに分けるジョブは
   * 左右の文字起こしと speakers.json）がすべて置いてあれば、文字起こしは済んでいて最後の記録だけが書けなかったので、
   * 完了として記録する（同じ中身なので結果は正しい）
   */
  private async failUnexpected(jobId: string, e: unknown): Promise<void> {
    try {
      const error = { message: `処理中にエラーが起きました: ${describeError(e)}`, exitCode: null, stderrTail: '' };
      // 記録は読まずに調べる（記録が一時的に読めないだけで、結果のそろったジョブを失敗にしない）。
      // どちらの形かは、書くときに読み直した記録の split で選ぶ
      const inPlace = await this.resultsInPlace(jobId);
      const close = (r: JobRecord) => (inPlace[r.split] ? finish(r, this.now()) : fail(r, error, this.now()));
      await this.update(jobId, (r) => (isTerminal(r.state) ? r : close(r)));
    } catch (again) {
      log.error(`ジョブ ${jobId} の失敗を記録できませんでした`, again);
    }
  }

  /** 分けない・左右に分ける、それぞれの形で、結果のファイルがすべてそろっているか */
  private async resultsInPlace(jobId: string): Promise<Readonly<Record<SplitMode, boolean>>> {
    const paths = this.deps.store.paths(jobId);
    const allThere = async (split: SplitMode) => {
      const found = await Promise.all(resultFiles({ split }, paths).map((f) => access(f).then(() => true, () => false)));
      return found.every(Boolean);
    };
    const [none, leftRight] = await Promise.all([allThere('none'), allThere('left_right')]);
    return { none, left_right: leftRight };
  }

  /**
   * 記録を読み直し、このサーバーの持ち物のときだけ change を当てて書く。
   * 書き込みは1本の列で順に行う。持ち主が変わっていたら null を返す。
   * 読めないときは例外にする（一時的な失敗を「引き継がれた」と取り違えて、動いている子を止めない）
   */
  private update(jobId: string, change: (rec: JobRecord) => JobRecord): Promise<JobRecord | null> {
    const step = this.writes.then(async () => {
      const { store } = this.deps;
      // 一時的に読めないだけ（ファイルを開きすぎているなど）なら、少し待って読み直す
      const rec = (await store.read(jobId)) ?? (await pause(READ_RETRY_MS).then(() => store.read(jobId)));
      if (rec === null) throw new Error(`ジョブ ${jobId} の記録を読めませんでした`);
      if (rec.ownerPid !== this.deps.pid) {
        log.warn(`ジョブ ${jobId} はほかのサーバーに引き継がれたので、記録を書きません`);
        return null;
      }
      const next = change(rec);
      return next === rec ? rec : this.deps.store.write(next);
    });
    this.writes = step.catch(() => undefined);
    return step;
  }

  private isMine(rec: JobRecord | null): boolean {
    return rec !== null && rec.state === 'queued' && rec.ownerPid === this.deps.pid;
  }

  /**
   * モデルがそろうまで待つ。そろえば true。止めるときは false（ジョブは待機のまま、次に起動したサーバーが続ける）。
   * ダウンロードに失敗したら、ジョブを失敗として書いて false（transcribe_start でやり直すと続きから取る）
   */
  private async waitForModel(jobId: string): Promise<boolean> {
    const model = this.deps.model;
    if (model === undefined) return true;
    // 止めている最中なら、待ち始めない（取り消しの知らせはもう過ぎている）
    if (this.abort.signal.aborted) return false;
    this.modelWaitJob = jobId;
    this.emit(jobId);
    try {
      const outcome = await model.ensure(this.abort.signal);
      if (outcome.ok) return true;
      if (!outcome.aborted) {
        log.warn(`ジョブ ${jobId} は、モデルをダウンロードできなかったので失敗にします`);
        await this.update(jobId, (r) => fail(r, outcome.error, this.now()));
      }
      return false;
    } finally {
      this.modelWaitJob = null;
    }
  }

  private async acquireLock(jobId: string): Promise<boolean> {
    const { lockFile, pid } = this.deps;
    await mkdir(dirname(lockFile), { recursive: true });
    const retryMs = this.deps.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    const options = { isAlive: this.isAlive };
    while (!this.abort.signal.aborted) {
      if (await tryAcquireLock(lockFile, pid, options)) {
        this.lockWaitJob = null;
        return true;
      }
      if (this.lockWaitJob !== jobId) {
        this.lockWaitJob = jobId;
        log.info(`ほかの文字起こしが終わるのを待っています（ジョブ ${jobId}）`);
      }
      await this.wake(jobId, retryMs, this.abort.signal);
    }
    this.lockWaitJob = null;
    return false;
  }

  /**
   * ロックを取ったあと、子を起こす前に毎回呼ぶ。
   * 子はロックを持つサーバーだけが起こし、いまはこのサーバーがロックを持ってまだ何も起こしていないので、
   * 記録に残っている子も、ジョブのフォルダで動いている ffmpeg・fluidaudiocli も、すべて残りもの
   * （記録する前に強制終了されたサーバーの子や、前に止めきれなかったものは、プロセスの一覧で見つける）。
   * すべて止まったら true。1つでも止まらなければ false
   */
  private async stopLeftovers(): Promise<boolean> {
    const { store, config } = this.deps;
    const withChildren = (await store.list()).filter((r) => r.childPid !== null);
    const recorded = await Promise.all(withChildren.map((r) => killLeftover(r.childPid, store.paths(r.jobId).dir)));
    const listed = await stopLeftoversUnder(store.root, [config.cliPath, locateBinary(config.ffmpegPath, config.binDirs)]);
    return listed && recorded.every((r) => r !== 'stuck');
  }

  private emit(jobId: string): void {
    this.events.emit('change', jobId);
  }

  /** jobId の変化を知らされるか、ms が過ぎるか、signal で取り消されるまで待つ */
  private wake(jobId: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.events.off('change', onChange);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const onChange = (id: string) => {
        if (id === jobId) done();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.events.on('change', onChange);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
