import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { access, appendFile, copyFile, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../../src/config.js';
import { isProcessAlive } from '../../src/jobs/lock.js';
import type { JobRecord } from '../../src/jobs/record.js';
import { JobRunner } from '../../src/jobs/runner.js';
import type { ModelOutcome } from '../../src/modelDownload.js';
import { JobStore } from '../../src/jobs/store.js';
import { adopt, enterPhase, newJob, retry, withChild } from '../../src/jobs/transitions.js';
import { probeMedia } from '../../src/media.js';
import { deadPid, FAKE_CLI, FIXTURES, SAMPLE_RAW, makeModelDir, makeTmpDir, removeDir, withEnv } from '../helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';

let root: string;
let config: Config;
let store: JobStore;
let runner: JobRunner;
let lockFile: string;

const spawned: number[] = [];

beforeEach(async () => {
  // 受付では本当のパス（/private/var/...）を記録するので、試験でもそれに合わせる
  root = await realpath(await makeTmpDir());
  const modelDir = await makeModelDir(root);
  config = Object.freeze({
    allowedDirs: [root], homeDir: join(root, 'home'), cliPath: FAKE_CLI, modelDir, ffmpegPath: FFMPEG, ffprobePath: FFPROBE, binDirs: [],
  });
  store = new JobStore(join(root, 'home', 'jobs'));
  lockFile = join(root, 'home', 'transcribe.lock');
  runner = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30 });
});

afterEach(async () => {
  await runner.shutdown();
  for (const pid of spawned.splice(0)) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 終わっている */ }
  }
  await removeDir(root);
});

let counter = 0;
async function addJob(fixture = 'audio.wav', ownerPid = process.pid): Promise<JobRecord> {
  counter += 1;
  const src = join(root, `src-${counter}-${fixture}`);
  await copyFile(join(FIXTURES, fixture), src);
  const media = fixture === 'broken.mp3'
    ? { kind: 'audio' as const, durationSec: 5, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 }
    : await probeMedia(src, FFPROBE);
  const jobId = counter.toString(16).padStart(16, '0');
  const info = await stat(src);
  const stamp = { size: info.size, mtimeMs: info.mtimeMs };
  return store.write(newJob({ jobId, sourcePath: src, media, ownerPid, now: new Date(), stamp }));
}

/** 強制終了したサーバーが残した fluidaudiocli の代わり（自分のプロセスグループで長く動く） */
function leftoverCli(audio: string): number {
  const child = spawn(FAKE_CLI, ['cohere-transcribe', audio], {
    detached: true, stdio: 'ignore', env: { ...process.env, FAKE_CLI_SLEEP: '30' },
  });
  child.unref();
  const pid = child.pid as number;
  spawned.push(pid);
  return pid;
}

async function waitForFile(path: string): Promise<string> {
  for (let i = 0; i < 100 && !(await exists(path)); i += 1) await pause(50);
  return (await readFile(path, 'utf8')).trim();
}

async function waitUntilIdle(r: JobRunner, jobId: string): Promise<void> {
  for (let i = 0; i < 200 && r.jobsAhead(jobId) !== null; i += 1) await pause(25);
}

const exists = (p: string) => access(p).then(() => true, () => false);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('JobRunner', () => {
  it('converts, transcribes and keeps the raw output in run.sh format', async () => {
    const argsFile = join(root, 'args.txt');
    await withEnv({ FAKE_CLI_ARGS_FILE: argsFile }, async () => {
      const job = await addJob();
      const phases: string[] = [];
      const off = runner.onChange(async (id) => {
        const r = await store.read(id);
        if (r?.phase) phases.push(r.phase);
      });
      runner.enqueue(job.jobId);
      const done = await runner.waitForTerminal(job.jobId, 10_000);
      off();
      expect(done).toMatchObject({ state: 'done', error: null });
      expect(done?.startedAt).not.toBeNull();
      const p = store.paths(job.jobId);
      expect(await readFile(p.raw, 'utf8')).toBe(await readFile(SAMPLE_RAW, 'utf8'));
      expect(await exists(p.audio)).toBe(false);
      expect(phases).toContain('transcribe');
      const args = (await readFile(argsFile, 'utf8')).trim().split('\n');
      expect(args).toEqual([
        'cohere-transcribe', p.audio, '--model', '2.0', '--model-dir', config.modelDir, '--language', 'ja',
        '--transcript-mode', 'verbatim', '--timestamps',
      ]);
    });
  });

  it('records a failure with the exit code and the end of stderr', async () => {
    await withEnv({ FAKE_CLI_EXIT: '3' }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      const rec = await runner.waitForTerminal(job.jobId, 10_000);
      expect(rec).toMatchObject({ state: 'failed', error: { exitCode: 3 } });
      expect(rec?.error?.stderrTail).toContain('fake failure');
      expect(await exists(store.paths(job.jobId).raw)).toBe(false);
    });
  });

  it('treats an empty transcript as a failure', async () => {
    await withEnv({ FAKE_CLI_EMPTY: '1' }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      const rec = await runner.waitForTerminal(job.jobId, 10_000);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('空') } });
    });
  });

  it('fails in the convert step when ffmpeg cannot read the file', async () => {
    const job = await addJob('broken.mp3');
    runner.enqueue(job.jobId);
    const rec = await runner.waitForTerminal(job.jobId, 10_000);
    expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('ffmpeg') } });
  });

  it('runs jobs one at a time, in order', async () => {
    await withEnv({ FAKE_CLI_SLEEP: '0.3' }, async () => {
      const a = await addJob();
      const b = await addJob();
      runner.enqueue(a.jobId);
      runner.enqueue(b.jobId);
      runner.enqueue(a.jobId); // 同じジョブを2回入れても1回だけ
      expect(runner.jobsAhead(b.jobId)).toBe(1);
      const rb = await runner.waitForTerminal(b.jobId, 10_000);
      const ra = await store.read(a.jobId);
      expect(ra?.state).toBe('done');
      expect(rb?.state).toBe('done');
      expect(Date.parse(rb!.startedAt!)).toBeGreaterThanOrEqual(Date.parse(ra!.finishedAt!));
      expect(runner.jobsAhead(a.jobId)).toBeNull();
    });
  });

  it('waits while another server holds the Mac-wide lock', async () => {
    await mkdir(join(root, 'home'), { recursive: true });
    await writeFile(lockFile, String(process.ppid));
    const job = await addJob();
    runner.enqueue(job.jobId);
    await pause(200);
    expect((await store.read(job.jobId))?.state).toBe('queued');
    expect(runner.isWaitingForLock(job.jobId)).toBe(true);
    await rm(lockFile); // 相手の文字起こしが終わった
    const rec = await runner.waitForTerminal(job.jobId, 10_000);
    expect(rec?.state).toBe('done');
  });

  it('leaves alone a job that another live server owns', async () => {
    const job = await addJob('audio.wav', process.ppid);
    runner.enqueue(job.jobId);
    await pause(200);
    expect((await store.read(job.jobId))?.state).toBe('queued');
    expect(runner.jobsAhead(job.jobId)).toBeNull();
  });

  it('stops the running program on shutdown and hands the job back', async () => {
    const pidFile = join(root, 'cli.pid');
    await withEnv({ FAKE_CLI_SLEEP: '20', FAKE_CLI_PID_FILE: pidFile }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      for (let i = 0; i < 100 && !(await exists(pidFile)); i += 1) await pause(50);
      const cliPid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(isProcessAlive(cliPid)).toBe(true);
      await runner.shutdown();
      await pause(100);
      expect(isProcessAlive(cliPid)).toBe(false);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'queued', ownerPid: null });
      expect(await exists(lockFile)).toBe(false);
    });
  });

  it('returns at the deadline while the job is still running', async () => {
    await withEnv({ FAKE_CLI_SLEEP: '2' }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      const t0 = Date.now();
      const rec = await runner.waitForTerminal(job.jobId, 300);
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(rec?.state).toMatch(/queued|running/);
    });
  });

  it('returns early when the caller cancels the wait', async () => {
    await withEnv({ FAKE_CLI_SLEEP: '2' }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 100);
      const t0 = Date.now();
      await runner.waitForTerminal(job.jobId, 5000, ctl.signal);
      expect(Date.now() - t0).toBeLessThan(1000);
    });
  });
});

describe('JobRunner checks the file again before working on it', () => {
  it('fails when the file was rewritten after it was accepted', async () => {
    const argsFile = join(root, 'args.txt');
    await withEnv({ FAKE_CLI_ARGS_FILE: argsFile }, async () => {
      const job = await addJob();
      await appendFile(job.sourcePath, Buffer.alloc(64));
      runner.enqueue(job.jobId);
      const rec = await runner.waitForTerminal(job.jobId, 10_000);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('書き換え') } });
      expect(await exists(argsFile)).toBe(false);
    });
  });

  it('fails when the file was swapped for a link to a file outside the allowed folders', async () => {
    const outside = await makeTmpDir();
    try {
      await copyFile(join(FIXTURES, 'audio.wav'), join(outside, 'secret.wav'));
      const job = await addJob();
      await rm(job.sourcePath);
      await symlink(join(outside, 'secret.wav'), job.sourcePath);
      runner.enqueue(job.jobId);
      const rec = await runner.waitForTerminal(job.jobId, 10_000);
      // 理由まで確かめる（コピーで日時が変わるので、「書き換えられた」の確かめでも止まってしまうため）
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('許可したフォルダの外') } });
    } finally {
      await removeDir(outside);
    }
  });
});

describe('JobRunner keeps one transcription at a time and never gets stuck', () => {
  it('stops a program that runs past its time limit', async () => {
    const limited = new JobRunner({
      store, config, pid: process.pid, lockFile, lockRetryMs: 30, timeouts: { convertMs: 10_000, transcribeMs: 300 },
    });
    try {
      await withEnv({ FAKE_CLI_SLEEP: '5' }, async () => {
        const job = await addJob();
        const t0 = Date.now();
        limited.enqueue(job.jobId);
        const rec = await limited.waitForTerminal(job.jobId, 10_000);
        expect(rec).toMatchObject({ state: 'failed', childPid: null, error: { message: expect.stringContaining('止めました') } });
        expect(Date.now() - t0).toBeLessThan(4_000);
      });
    } finally {
      await limited.shutdown();
    }
  });

  it('before taking the lock of a server that was killed, stops the transcription it left running', async () => {
    const dead = await deadPid();
    await mkdir(join(root, 'home'), { recursive: true });
    await writeFile(lockFile, `${dead}\n`);
    const orphan = await addJob('audio.wav', dead);
    const orphanAudio = store.paths(orphan.jobId).audio;
    await copyFile(join(FIXTURES, 'audio.wav'), orphanAudio);
    const left = leftoverCli(orphanAudio);
    await store.write(withChild(enterPhase(orphan, 'transcribe', new Date()), left));
    await pause(200);
    expect(isProcessAlive(left)).toBe(true);

    const job = await addJob();
    runner.enqueue(job.jobId);
    const rec = await runner.waitForTerminal(job.jobId, 10_000);
    expect(rec?.state).toBe('done');
    expect(isProcessAlive(left)).toBe(false);
  });

  it('also stops a leftover the killed server had no time to write down', async () => {
    const dead = await deadPid();
    await mkdir(join(root, 'home'), { recursive: true });
    await writeFile(lockFile, `${dead}\n`);
    const orphan = await addJob('audio.wav', dead);
    const orphanAudio = store.paths(orphan.jobId).audio;
    await copyFile(join(FIXTURES, 'audio.wav'), orphanAudio);
    const left = leftoverCli(orphanAudio);
    await store.write(enterPhase(orphan, 'transcribe', new Date())); // childPid は null のまま
    await pause(200);

    const job = await addJob();
    runner.enqueue(job.jobId);
    expect((await runner.waitForTerminal(job.jobId, 10_000))?.state).toBe('done');
    expect(isProcessAlive(left)).toBe(false);
  });

  it('checks for leftovers before every job, not only when taking over a lock', async () => {
    // ロックは空いているのに、ジョブのフォルダで前の fluidaudiocli が動いている（止めきれなかった残りなど）
    const other = await addJob();
    const otherAudio = store.paths(other.jobId).audio;
    await copyFile(join(FIXTURES, 'audio.wav'), otherAudio);
    const left = leftoverCli(otherAudio);
    await pause(200);
    const job = await addJob();
    runner.enqueue(job.jobId);
    expect((await runner.waitForTerminal(job.jobId, 10_000))?.state).toBe('done');
    expect(isProcessAlive(left)).toBe(false);
  });

  it('records a job as done, not failed, when its result is in place but the last update could not read the record', async () => {
    let armed = false;
    let readsAfterArming = 0;
    class FlakyStore extends JobStore {
      override async read(jobId: string): Promise<JobRecord | null> {
        if (armed) {
          readsAfterArming += 1;
          // 1回目は fluidaudiocli の番号を書くとき。2・3回目（完了を書くときと、その読み直し）だけ失敗させる
          if (readsAfterArming === 2 || readsAfterArming === 3) return null;
        }
        return super.read(jobId);
      }
      override async write(rec: JobRecord): Promise<JobRecord> {
        const saved = await super.write(rec);
        if (rec.phase === 'transcribe') armed = true;
        return saved;
      }
    }
    const flaky = new JobRunner({ store: new FlakyStore(join(root, 'home', 'jobs')), config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      const job = await addJob();
      flaky.enqueue(job.jobId);
      await waitUntilIdle(flaky, job.jobId);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'done', error: null });
      expect(await exists(store.paths(job.jobId).raw)).toBe(true);
    } finally {
      await flaky.shutdown();
    }
  });

  it('records a job as done when its result is in place, even if the record cannot be read while the failure is handled', async () => {
    let armed = false;
    let readsAfterArming = 0;
    class FlakyStore extends JobStore {
      override async read(jobId: string): Promise<JobRecord | null> {
        if (armed) {
          readsAfterArming += 1;
          // 2・3回目（完了を書くときと、その読み直し）に加えて、4回目（思わぬ失敗を記録する最初の読み込み）も失敗させる
          if (readsAfterArming >= 2 && readsAfterArming <= 4) return null;
        }
        return super.read(jobId);
      }
      override async write(rec: JobRecord): Promise<JobRecord> {
        const saved = await super.write(rec);
        if (rec.phase === 'transcribe') armed = true;
        return saved;
      }
    }
    const flaky = new JobRunner({ store: new FlakyStore(join(root, 'home', 'jobs')), config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      const job = await addJob();
      flaky.enqueue(job.jobId);
      await waitUntilIdle(flaky, job.jobId);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'done', error: null });
    } finally {
      await flaky.shutdown();
    }
  });

  it('keeps the program running when its record cannot be read for a moment', async () => {
    let failNextRead = false;
    let armed = false;
    class FlakyStore extends JobStore {
      override async read(jobId: string): Promise<JobRecord | null> {
        if (failNextRead) {
          failNextRead = false;
          return null;
        }
        return super.read(jobId);
      }
      override async write(rec: JobRecord): Promise<JobRecord> {
        const saved = await super.write(rec);
        // 文字起こしの段階に入った直後の読み直し（fluidaudiocli の番号を書くとき）だけ失敗させる
        if (rec.phase === 'transcribe' && !armed) {
          armed = true;
          failNextRead = true;
        }
        return saved;
      }
    }
    const flaky = new JobRunner({ store: new FlakyStore(join(root, 'home', 'jobs')), config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      await withEnv({ FAKE_CLI_SLEEP: '0.5' }, async () => {
        const job = await addJob();
        flaky.enqueue(job.jobId);
        await waitUntilIdle(flaky, job.jobId);
        expect(await store.read(job.jobId)).toMatchObject({ state: 'done' });
      });
    } finally {
      await flaky.shutdown();
    }
  });

  it('remembers the running program in the job record, and forgets it when done', async () => {
    const pidFile = join(root, 'cli.pid');
    await withEnv({ FAKE_CLI_SLEEP: '1', FAKE_CLI_PID_FILE: pidFile }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      const cliPid = Number(await waitForFile(pidFile));
      await pause(100);
      expect((await store.read(job.jobId))?.childPid).toBe(cliPid);
      const rec = await runner.waitForTerminal(job.jobId, 10_000);
      expect(rec).toMatchObject({ state: 'done', childPid: null });
    });
  });

  it('marks the job failed when something unexpected breaks before it runs', async () => {
    const blocker = join(root, 'not-a-folder');
    await writeFile(blocker, '');
    const broken = new JobRunner({ store, config, pid: process.pid, lockFile: join(blocker, 'transcribe.lock'), lockRetryMs: 30 });
    try {
      const job = await addJob();
      broken.enqueue(job.jobId);
      const rec = await broken.waitForTerminal(job.jobId, 5_000);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('エラー') } });
    } finally {
      await broken.shutdown();
    }
  });

  it('does not overwrite a job that another server took over meanwhile', async () => {
    const pidFile = join(root, 'cli.pid');
    await withEnv({ FAKE_CLI_SLEEP: '0.5', FAKE_CLI_PID_FILE: pidFile }, async () => {
      const job = await addJob();
      runner.enqueue(job.jobId);
      await waitForFile(pidFile);
      const running = await store.read(job.jobId);
      await store.write(adopt(running as JobRecord, process.ppid));
      await waitUntilIdle(runner, job.jobId);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'queued', ownerPid: process.ppid });
    });
  });

  it('runs a job again when it is put back in line while its last attempt is finishing', async () => {
    let retried = false;
    class RetryingStore extends JobStore {
      override async write(rec: JobRecord): Promise<JobRecord> {
        const saved = await super.write(rec);
        if (rec.state === 'failed' && !retried) {
          // transcribe_start が、失敗を書いた直後・列から外す前にやり直しを受け付けた
          retried = true;
          await super.write(retry(rec, process.pid));
          racing.enqueue(rec.jobId);
        }
        return saved;
      }
    }
    store = new RetryingStore(join(root, 'home', 'jobs'));
    const racing = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      await withEnv({ FAKE_CLI_EXIT: '3' }, async () => {
        const job = await addJob();
        racing.enqueue(job.jobId);
        await waitUntilIdle(racing, job.jobId);
        await pause(100);
        await waitUntilIdle(racing, job.jobId);
        expect(await store.read(job.jobId)).toMatchObject({ state: 'failed', attempt: 2 });
      });
    } finally {
      await racing.shutdown();
    }
  });
});

/** ensure を外から終わらせられる、偽のモデルのダウンロード */
function gate() {
  let open: (o: ModelOutcome) => void = () => undefined;
  const calls: AbortSignal[] = [];
  const abortedAtCall: boolean[] = [];
  const done = new Promise<ModelOutcome>((resolve) => { open = resolve; });
  const model = {
    ensure: (signal: AbortSignal) => {
      calls.push(signal);
      abortedAtCall.push(signal.aborted);
      return new Promise<ModelOutcome>((resolve) => {
        signal.addEventListener('abort', () => resolve({ ok: false, aborted: true }), { once: true });
        void done.then(resolve);
      });
    },
  };
  return { model, calls, abortedAtCall, open: (o: ModelOutcome) => open(o) };
}

describe('JobRunner waits for the model before transcribing', () => {
  it('waits outside the transcription lock, then runs the job when the model is there', async () => {
    const g = gate();
    const r = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30, model: g.model });
    try {
      const job = await addJob();
      r.enqueue(job.jobId);
      await pause(100);
      expect(r.isWaitingForModel(job.jobId)).toBe(true);
      expect(r.isWaitingForLock(job.jobId)).toBe(false);
      expect(await exists(lockFile)).toBe(false);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'queued', phase: null });
      g.open({ ok: true });
      await r.waitForTerminal(job.jobId, 10_000);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'done' });
      expect(r.isWaitingForModel(job.jobId)).toBe(false);
    } finally {
      await r.shutdown();
    }
  });

  it('fails the job with the download error, and wakes a waiting status call at once', async () => {
    const g = gate();
    const r = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30, model: g.model });
    try {
      const job = await addJob();
      r.enqueue(job.jobId);
      await pause(50);
      const waiting = r.waitForTerminal(job.jobId, 10_000);
      const t0 = Date.now();
      g.open({ ok: false, aborted: false, error: { message: 'ダウンロードできませんでした', exitCode: null, stderrTail: 'HTTP 503' } });
      expect(await waiting).toMatchObject({ state: 'failed', error: { message: 'ダウンロードできませんでした', exitCode: null, stderrTail: 'HTTP 503' } });
      expect(Date.now() - t0).toBeLessThan(1_500);
    } finally {
      await r.shutdown();
    }
  });

  it('does not start waiting for the model once the server is stopping', async () => {
    const g = gate();
    const r = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30, model: g.model });
    const job = await addJob();
    r.enqueue(job.jobId);
    await r.shutdown();
    // 取り消し済みの知らせで待ち始めると、知らせがもう来ないので止まらなくなる
    expect(g.abortedAtCall).not.toContain(true);
    expect(await store.read(job.jobId)).toMatchObject({ state: 'queued' });
  });

  it('leaves the job waiting, not failed, when the server stops during the download', async () => {
    const g = gate();
    const r = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30, model: g.model });
    const job = await addJob();
    r.enqueue(job.jobId);
    await pause(50);
    await r.shutdown();
    expect(g.calls[0]?.aborted).toBe(true);
    expect(await store.read(job.jobId)).toMatchObject({ state: 'queued' });
  });
});
