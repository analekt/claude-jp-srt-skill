import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../../src/config.js';
import { killLeftover, removeStaleParts, stopLeftoversUnder } from '../../src/jobs/leftover.js';
import { isProcessAlive } from '../../src/jobs/lock.js';
import { JobRunner } from '../../src/jobs/runner.js';
import { JobStore } from '../../src/jobs/store.js';
import { adopt, enterPhase, newJob, withChild } from '../../src/jobs/transitions.js';
import { deadPid, FAKE_CLI, FIXTURES, makeModelDir, makeTmpDir, removeDir } from '../helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';
const JOB = '00000000000000aa';
const media = { kind: 'audio' as const, durationSec: 6.9, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };

let root: string;
let store: JobStore;
let jobDir: string;
const spawned: number[] = [];

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  store = new JobStore(join(root, 'home', 'jobs'));
  jobDir = store.paths(JOB).dir;
  await mkdir(jobDir, { recursive: true });
  await copyFile(join(FIXTURES, 'audio.wav'), join(jobDir, 'audio.wav'));
});

afterEach(async () => {
  for (const pid of spawned.splice(0)) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 終わっている */ }
  }
  await removeDir(root);
});

/** 死んだサーバーが残した fluidaudiocli の代わり（自分のプロセスグループで長く動く） */
function leftoverCli(args: string[]): number {
  const child = spawn(FAKE_CLI, args, {
    detached: true, stdio: 'ignore', env: { ...process.env, FAKE_CLI_SLEEP: '30' },
  });
  child.unref();
  const pid = child.pid as number;
  spawned.push(pid);
  return pid;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('killLeftover', () => {
  it('stops a program that is still working on this job', async () => {
    const pid = leftoverCli(['cohere-transcribe', join(jobDir, 'audio.wav')]);
    await pause(200);
    await expect(killLeftover(pid, jobDir)).resolves.toBe('stopped');
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('leaves alone a process whose command line does not mention this job (pid reused)', async () => {
    await copyFile(join(FIXTURES, 'audio.wav'), join(root, 'elsewhere.wav'));
    const pid = leftoverCli(['cohere-transcribe', join(root, 'elsewhere.wav')]);
    await pause(200);
    expect(isProcessAlive(pid)).toBe(true);
    await expect(killLeftover(pid, jobDir)).resolves.toBe('none');
    expect(isProcessAlive(pid)).toBe(true);
  });

  it('does nothing for a finished process or no pid', async () => {
    await expect(killLeftover(await deadPid(), jobDir)).resolves.toBe('none');
    await expect(killLeftover(null, jobDir)).resolves.toBe('none');
  });
});

describe('stopLeftoversUnder (searching the process list, for children nobody recorded)', () => {
  it('stops our programs working under the jobs folder, and leaves everything else alone', async () => {
    const jobsRoot = join(root, 'home', 'jobs');
    const ours = leftoverCli(['cohere-transcribe', join(jobDir, 'audio.wav')]);
    await copyFile(join(FIXTURES, 'audio.wav'), join(root, 'elsewhere.wav'));
    const elsewhere = leftoverCli(['cohere-transcribe', join(root, 'elsewhere.wav')]);
    // ジョブのフォルダも fluidaudiocli のパスも引数に持つが、起動しているのは別のもの（ユーザーのスクリプトなど）
    const otherProgram = spawn('/bin/sh', ['-c', 'sleep 30', FAKE_CLI, join(jobDir, 'audio.wav')], { detached: true, stdio: 'ignore' });
    spawned.push(otherProgram.pid as number);
    await pause(200);
    await expect(stopLeftoversUnder(jobsRoot, [FAKE_CLI, '/opt/homebrew/bin/ffmpeg'])).resolves.toBe(true);
    expect(isProcessAlive(ours)).toBe(false);
    expect(isProcessAlive(elsewhere)).toBe(true);
    expect(isProcessAlive(otherProgram.pid as number)).toBe(true);
  });

  it('says all clear when nothing is running', async () => {
    await expect(stopLeftoversUnder(join(root, 'home', 'jobs'), [FAKE_CLI])).resolves.toBe(true);
  });
});

describe('removeStaleParts', () => {
  it('removes half-written files and keeps the rest', async () => {
    await writeFile(join(jobDir, 'cohere_raw.txt.1234.ab.part'), 'x');
    await writeFile(join(jobDir, 'audio.wav.1234.ab.part'), 'x');
    await removeStaleParts(jobDir);
    expect((await readdir(jobDir)).sort()).toEqual(['audio.wav']);
  });
});

describe('JobRunner with a leftover program from a server that was killed', () => {
  it('stops the leftover first, so only one transcription runs, then finishes the job', async () => {
    const config: Config = Object.freeze({
      allowedDirs: [root], homeDir: join(root, 'home'), cliPath: FAKE_CLI,
      modelDir: await makeModelDir(root), ffmpegPath: FFMPEG, ffprobePath: FFPROBE, binDirs: [],
    });
    const src = join(root, 'talk.wav');
    await copyFile(join(FIXTURES, 'audio.wav'), src);
    const leftover = leftoverCli(['cohere-transcribe', join(jobDir, 'audio.wav')]);
    const dead = await deadPid();
    const crashed = withChild(enterPhase(newJob({ jobId: JOB, sourcePath: src, media, ownerPid: dead, now: new Date() }), 'transcribe', new Date()), leftover);
    await store.write(adopt(crashed, process.pid));

    const runner = new JobRunner({ store, config, pid: process.pid, lockFile: join(config.homeDir, 'transcribe.lock'), lockRetryMs: 30 });
    try {
      runner.enqueue(JOB);
      const rec = await runner.waitForTerminal(JOB, 10_000);
      expect(rec).toMatchObject({ state: 'done', childPid: null });
      expect(isProcessAlive(leftover)).toBe(false);
    } finally {
      await runner.shutdown();
    }
  });
});
