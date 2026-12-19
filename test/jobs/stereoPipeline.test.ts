import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import {
  access, appendFile, chmod, copyFile, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '../../src/config.js';
import type { JobRecord } from '../../src/jobs/record.js';
import { JobRunner } from '../../src/jobs/runner.js';
import { splitConvertArgs } from '../../src/jobs/stereoPipeline.js';
import { JobStore } from '../../src/jobs/store.js';
import { newJob } from '../../src/jobs/transitions.js';
import { inputArgs, probeMedia } from '../../src/media.js';
import type { SplitMode } from '../../src/stereo/split.js';
import { FAKE_CLI, FIXTURES, SAMPLE_RAW, SAMPLE_RAW_R, makeModelDir, makeTmpDir, removeDir, withEnv } from '../helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';
const run = promisify(execFile);

let root: string;
let config: Config;
let store: JobStore;
let runner: JobRunner;
let lockFile: string;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  config = Object.freeze({
    allowedDirs: [root], homeDir: join(root, 'home'), cliPath: FAKE_CLI, modelDir: await makeModelDir(root),
    ffmpegPath: FFMPEG, ffprobePath: FFPROBE, binDirs: [],
  });
  store = new JobStore(join(root, 'home', 'jobs'));
  lockFile = join(root, 'home', 'transcribe.lock');
  runner = new JobRunner({ store, config, pid: process.pid, lockFile, lockRetryMs: 30 });
});

afterEach(async () => {
  await runner.shutdown();
  await removeDir(root);
});

let counter = 0;
async function addJob(fixture = 'stereo_two_speakers.mp3', split: SplitMode = 'left_right', s = store): Promise<JobRecord> {
  counter += 1;
  const src = join(root, `src-${counter}-${fixture}`);
  await copyFile(join(FIXTURES, fixture), src);
  const info = await stat(src);
  const jobId = (0xa000 + counter).toString(16).padStart(16, '0');
  return s.write(newJob({
    jobId, sourcePath: src, media: await probeMedia(src, FFPROBE), ownerPid: process.pid, now: new Date(),
    stamp: { size: info.size, mtimeMs: info.mtimeMs }, split,
  }));
}

const exists = (p: string) => access(p).then(() => true, () => false);
/** ジョブのフォルダに残った、作りかけ（.part）と左右の wav */
const leftovers = async (dir: string) => (await readdir(dir)).filter((n) => n.endsWith('.part') || n.endsWith('.wav'));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntilIdle(r: JobRunner, jobId: string): Promise<void> {
  for (let i = 0; i < 200 && r.jobsAhead(jobId) !== null; i += 1) await pause(25);
}

async function runToEnd(job: JobRecord, r = runner): Promise<JobRecord | null> {
  r.enqueue(job.jobId);
  return r.waitForTerminal(job.jobId, 10_000);
}

/** いちばん大きい音（dB。volumedetect は数値のゼロに -91dB 前後を返す）とチャンネル数 */
async function peak(file: string): Promise<{ maxDb: number; channels: number | null }> {
  const { stderr } = await run(FFMPEG, ['-nostdin', '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
  const max = stderr.match(/max_volume: (-?[\d.]+|-inf) dB/)?.[1];
  return { maxDb: max === undefined || max === '-inf' ? -Infinity : Number(max), channels: (await probeMedia(file, FFPROBE)).channels };
}

/** 分けないジョブと同じ fluidaudiocli の引数（タブでつないだ1行） */
const cliLine = (audio: string) => [
  'cohere-transcribe', audio, '--model', '2.0', '--model-dir', config.modelDir, '--language', 'ja',
  '--transcript-mode', 'verbatim', '--timestamps',
].join('\t');

describe('JobRunner: 話者ごとに分けるジョブ（split: "left_right"）', () => {
  it('左右に分けて変換し、左・右の順に文字起こしして、最後にそろったしるしを書く', async () => {
    const calls = join(root, 'calls.txt');
    const argsLog = join(root, 'args.log');
    await withEnv({ FAKE_CLI_CALLS_FILE: calls, FAKE_CLI_ARGS_LOG: argsLog }, async () => {
      const job = await addJob();
      const phases: string[] = [];
      const off = runner.onChange(async (id) => {
        const p = (await store.read(id))?.phase;
        if (p && phases.at(-1) !== p) phases.push(p);
      });
      const done = await runToEnd(job);
      off();
      expect(done).toMatchObject({ state: 'done', split: 'left_right', version: 2, error: null });
      expect(phases).toEqual(['convert', 'transcribe_left', 'transcribe_right']);
      const p = store.paths(job.jobId);
      expect(await readFile(p.sides.L.raw, 'utf8')).toBe(await readFile(SAMPLE_RAW, 'utf8'));
      expect(await readFile(p.sides.R.raw, 'utf8')).toBe(await readFile(SAMPLE_RAW_R, 'utf8'));
      expect(JSON.parse(await readFile(p.speakers, 'utf8'))).toEqual({ version: 1, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' } });
      expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual([p.sides.L.audio, p.sides.R.audio]);
      // 左右とも、分けないジョブと同じ引数で文字起こしする
      expect((await readFile(argsLog, 'utf8')).trim().split('\n')).toEqual([cliLine(p.sides.L.audio), cliLine(p.sides.R.audio)]);
      // 分けないジョブの結果は作らず、wav と書きかけは残さない
      expect(await exists(p.raw)).toBe(false);
      expect(await exists(p.sides.L.audio)).toBe(false);
      expect(await exists(p.sides.R.audio)).toBe(false);
      expect((await readdir(p.dir)).filter((n) => n.endsWith('.part') || n.endsWith('.wav'))).toEqual([]);
    });
  });

  it('左の音を左の文字起こしに、右の音を右の文字起こしに渡す', async () => {
    // 右が無音の素材：左の wav には音が、右の wav には数値のゼロが届くはず
    const keep = join(root, 'keep');
    await mkdir(keep);
    await withEnv({ FAKE_CLI_KEEP_DIR: keep }, async () => {
      expect(await runToEnd(await addJob('stereo_right_silent.wav'))).toMatchObject({ state: 'done' });
    });
    const left = await peak(join(keep, 'audio.L.wav'));
    const right = await peak(join(keep, 'audio.R.wav'));
    expect(left).toMatchObject({ channels: 1 });
    expect(right).toMatchObject({ channels: 1 });
    expect(left.maxDb).toBeGreaterThan(-40);
    expect(right.maxDb).toBeLessThan(-80);
  });

  it.each([
    ['結果が空', { FAKE_CLI_EMPTY_SIDE: 'R' }, '右の人の声の文字起こしの結果が空'],
    ['終了コード 3', { FAKE_CLI_FAIL_SIDE: 'R' }, '右の人の声の文字起こしが止まりました'],
  ])('左右の標準エラーは別々のログに書き、右の失敗（%s）には右のログだけを添える', async (_, env, message) => {
    await withEnv({ FAKE_CLI_STDERR_NOTE: '1', ...env }, async () => {
      const job = await addJob();
      const p = store.paths(job.jobId);
      // 前の試みのログが残っていても、試みのたびに空にして、今回の失敗の理由に混ぜない
      const logs = [p.log, p.sides.L.log, p.sides.R.log];
      await Promise.all(logs.map((f) => writeFile(f, 'stale line from an earlier attempt\n')));
      const rec = await runToEnd(job);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining(message) } });
      expect(rec?.error?.stderrTail).toContain('fake note: audio.R.wav');
      expect(rec?.error?.stderrTail).not.toContain('audio.L.wav');
      expect(rec?.error?.stderrTail).not.toContain('earlier attempt');
      expect(await readFile(p.sides.L.log, 'utf8')).toContain('fake note: audio.L.wav');
      expect(await readFile(p.sides.R.log, 'utf8')).not.toContain('audio.L.wav');
      for (const f of logs) expect(await readFile(f, 'utf8')).not.toContain('earlier attempt');
    });
  });

  it('受付のあとで書き換えられたファイルは、文字起こしせずに失敗にする', async () => {
    const calls = join(root, 'calls.txt');
    await withEnv({ FAKE_CLI_CALLS_FILE: calls }, async () => {
      const job = await addJob();
      await appendFile(job.sourcePath, Buffer.alloc(64));
      expect(await runToEnd(job)).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('書き換え') } });
      expect(await exists(calls)).toBe(false);
    });
  });

  it('受付のあとで許可フォルダの外へのリンクに差し替えられたら、文字起こしせずに失敗にする', async () => {
    const outside = await makeTmpDir();
    const calls = join(root, 'calls.txt');
    try {
      await copyFile(join(FIXTURES, 'stereo_two_speakers.mp3'), join(outside, 'secret.mp3'));
      await withEnv({ FAKE_CLI_CALLS_FILE: calls }, async () => {
        const job = await addJob();
        await rm(job.sourcePath);
        await symlink(join(outside, 'secret.mp3'), job.sourcePath);
        // 理由まで確かめる（受付のあとの3つの確かめのうち、許可したフォルダの確かめで止まったこと）
        expect(await runToEnd(job)).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('許可したフォルダの外') } });
        expect(await exists(calls)).toBe(false);
      });
    } finally {
      await removeDir(outside);
    }
  });

  it('片側の文字起こしが時間を過ぎたら止め、どちらの側かを伝えて失敗にする', async () => {
    const limited = new JobRunner({
      store, config, pid: process.pid, lockFile, lockRetryMs: 30, timeouts: { convertMs: 10_000, transcribeMs: 300 },
    });
    try {
      await withEnv({ FAKE_CLI_SLEEP: '5' }, async () => {
        const job = await addJob();
        const t0 = Date.now();
        const rec = await runToEnd(job, limited);
        expect(rec).toMatchObject({ state: 'failed', childPid: null, error: { message: expect.stringContaining('止めました') } });
        expect(rec?.error?.message).toContain('左の人の声');
        expect(Date.now() - t0).toBeLessThan(4_000);
        expect(await leftovers(store.paths(job.jobId).dir)).toEqual([]);
      });
    } finally {
      await limited.shutdown();
    }
  });

  it('左右の wav に分けられなければ、文字起こしせずに失敗にし、ffmpeg の出力を添える', async () => {
    const fakeFfmpeg = join(root, 'fake-ffmpeg.sh');
    // 本物の ffmpeg のように、出力のファイル（*.part）を作ってから失敗する
    await writeFile(fakeFfmpeg, [
      '#!/bin/bash',
      'for a in "$@"; do case "$a" in *.part) : > "$a" ;; esac; done',
      'echo "fake ffmpeg cannot split" >&2',
      'exit 1',
      '',
    ].join('\n'));
    await chmod(fakeFfmpeg, 0o755);
    const calls = join(root, 'calls.txt');
    const broken = new JobRunner({ store, config: { ...config, ffmpegPath: fakeFfmpeg }, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      await withEnv({ FAKE_CLI_CALLS_FILE: calls }, async () => {
        const job = await addJob();
        const rec = await runToEnd(job, broken);
        expect(rec).toMatchObject({
          state: 'failed', childPid: null, error: { exitCode: 1, message: expect.stringContaining('左右の wav に分けられませんでした') },
        });
        expect(rec?.error?.stderrTail).toContain('fake ffmpeg cannot split');
        expect(await exists(calls)).toBe(false);
        expect(await leftovers(store.paths(job.jobId).dir)).toEqual([]);
      });
    } finally {
      await broken.shutdown();
    }
  });

  it('右で失敗したら失敗にし、そろったしるしは書かない', async () => {
    await withEnv({ FAKE_CLI_FAIL_SIDE: 'R' }, async () => {
      const job = await addJob();
      const rec = await runToEnd(job);
      expect(rec).toMatchObject({ state: 'failed', error: { exitCode: 3, message: expect.stringContaining('右') } });
      expect(rec?.error?.stderrTail).toContain('fake failure on side R');
      const p = store.paths(job.jobId);
      expect(await exists(p.speakers)).toBe(false);
      expect(await exists(p.sides.R.raw)).toBe(false);
      // 右の wav と、右の文字起こしの作りかけを残さない
      expect(await leftovers(p.dir)).toEqual([]);
    });
  });

  it('片側の文字起こしが空なら、どちらの側かを伝えて失敗にする', async () => {
    await withEnv({ FAKE_CLI_EMPTY: '1' }, async () => {
      const rec = await runToEnd(await addJob());
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('左の人の声の文字起こしの結果が空') } });
    });
  });

  it('始める前に、前の試みのしるしと結果を消す（左と右のあいだで止まったものを、済んだものと取り違えない）', async () => {
    const job = await addJob();
    const p = store.paths(job.jobId);
    await writeFile(p.speakers, '{}');
    await writeFile(p.sides.L.raw, 'old');
    await writeFile(p.sides.R.raw, 'old');
    await withEnv({ FAKE_CLI_FAIL_SIDE: 'L' }, async () => {
      expect(await runToEnd(job)).toMatchObject({ state: 'failed' });
    });
    expect(await exists(p.speakers)).toBe(false);
    expect(await exists(p.sides.L.raw)).toBe(false);
    expect(await exists(p.sides.R.raw)).toBe(false);
  });

  it('結果がそろっていれば、最後の記録が書けなくても完了として記録する', async () => {
    let armed = false;
    let readsAfterArming = 0;
    class FlakyStore extends JobStore {
      override async read(jobId: string): Promise<JobRecord | null> {
        if (armed) {
          readsAfterArming += 1;
          // 1回目は右の fluidaudiocli の番号を書くとき。2・3回目（完了を書くときと、その読み直し）だけ失敗させる
          if (readsAfterArming === 2 || readsAfterArming === 3) return null;
        }
        return super.read(jobId);
      }
      override async write(rec: JobRecord): Promise<JobRecord> {
        const saved = await super.write(rec);
        if (rec.phase === 'transcribe_right') armed = true;
        return saved;
      }
    }
    const flaky = new FlakyStore(store.root);
    const r = new JobRunner({ store: flaky, config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      const job = await addJob(undefined, undefined, flaky);
      r.enqueue(job.jobId);
      await waitUntilIdle(r, job.jobId);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'done', error: null });
    } finally {
      await r.shutdown();
    }
  });

  it('結果がそろっていれば、思わぬ失敗を記録するときに記録が読めなくても、完了として記録する', async () => {
    let armed = false;
    let readsAfterArming = 0;
    class FlakyStore extends JobStore {
      override async read(jobId: string): Promise<JobRecord | null> {
        if (armed) {
          readsAfterArming += 1;
          // 2〜4回目（完了を書くとき、その読み直し、思わぬ失敗を記録する最初の読み込み）を失敗させる
          if (readsAfterArming >= 2 && readsAfterArming <= 4) return null;
        }
        return super.read(jobId);
      }
      override async write(rec: JobRecord): Promise<JobRecord> {
        const saved = await super.write(rec);
        if (rec.phase === 'transcribe_right') armed = true;
        return saved;
      }
    }
    const flaky = new FlakyStore(store.root);
    const r = new JobRunner({ store: flaky, config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      const job = await addJob(undefined, undefined, flaky);
      r.enqueue(job.jobId);
      await waitUntilIdle(r, job.jobId);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'done', error: null });
    } finally {
      await r.shutdown();
    }
  });

  it('左と右のあいだで思わぬエラーが起きたら、左の結果があっても失敗として記録する', async () => {
    let broken = false;
    class BreakingStore extends JobStore {
      override async write(rec: JobRecord): Promise<JobRecord> {
        if (rec.phase === 'transcribe_right' && !broken) {
          broken = true;
          throw new Error('記録を書けません');
        }
        return super.write(rec);
      }
    }
    const breaking = new BreakingStore(store.root);
    const r = new JobRunner({ store: breaking, config, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      const job = await addJob(undefined, undefined, breaking);
      r.enqueue(job.jobId);
      await waitUntilIdle(r, job.jobId);
      expect(await store.read(job.jobId)).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('記録を書けません') } });
      expect(await exists(store.paths(job.jobId).speakers)).toBe(false);
    } finally {
      await r.shutdown();
    }
  });

  it('分けないジョブは、今までどおり1回だけ文字起こしする', async () => {
    const calls = join(root, 'calls.txt');
    await withEnv({ FAKE_CLI_CALLS_FILE: calls }, async () => {
      const job = await addJob('stereo_two_speakers.mp3', 'none');
      expect(await runToEnd(job)).toMatchObject({ state: 'done', split: 'none', version: 1 });
      const p = store.paths(job.jobId);
      expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual([p.audio]);
      expect(await exists(p.raw)).toBe(true);
      expect(await exists(p.speakers)).toBe(false);
    });
  });
});

describe('splitConvertArgs', () => {
  it('1回の読み込みで、1本目の音声の左（c0）と右（c1）を、それぞれ 16kHz モノラルの wav にする', () => {
    expect(splitConvertArgs('/in/a.mp3', '/out/L.part', '/out/R.part')).toEqual([
      '-nostdin', '-v', 'error', '-y', ...inputArgs('/in/a.mp3'),
      '-map', '0:a:0', '-vn', '-af', 'pan=mono|c0=c0', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', '/out/L.part',
      '-map', '0:a:0', '-vn', '-af', 'pan=mono|c0=c1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', '/out/R.part',
    ]);
  });

  it('本物の ffmpeg で、左の wav には左だけ、右の wav には右だけが入る', async () => {
    const left = join(root, 'L.wav');
    const right = join(root, 'R.wav');
    await run(FFMPEG, splitConvertArgs(join(FIXTURES, 'stereo_right_silent.wav'), left, right));
    const l = await peak(left);
    const r = await peak(right);
    expect(l).toMatchObject({ channels: 1 });
    expect(r).toMatchObject({ channels: 1 });
    expect(l.maxDb).toBeGreaterThan(-40);
    // 右は数値のゼロ（volumedetect は -91dB 前後を返す）
    expect(r.maxDb).toBeLessThan(-80);
  });
});
