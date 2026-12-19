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
import type { PhaseTimeouts } from '../../src/jobs/pipelineSteps.js';
import { levelsArgs, splitConvertArgs } from '../../src/jobs/stereoPipeline.js';
import { JobStore } from '../../src/jobs/store.js';
import { newJob } from '../../src/jobs/transitions.js';
import { inputArgs, probeMedia } from '../../src/media.js';
import { levelsFromPowers, readLevels, stereoFramePowers } from '../../src/stereo/levels.js';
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
  const src = join(root, `src-${counter + 1}-${fixture}`);
  await copyFile(join(FIXTURES, fixture), src);
  return addJobFor(src, split, s);
}

/** root に置いたファイルの、話者ごとに分けるジョブ */
async function addJobFor(src: string, split: SplitMode = 'left_right', s = store): Promise<JobRecord> {
  counter += 1;
  const info = await stat(src);
  const jobId = (0xa000 + counter).toString(16).padStart(16, '0');
  return s.write(newJob({
    jobId, sourcePath: src, media: await probeMedia(src, FFPROBE), ownerPid: process.pid, now: new Date(),
    stamp: { size: info.size, mtimeMs: info.mtimeMs }, split,
  }));
}

/** 16kHz ステレオの 32bit float の wav（標本は左右が交互） */
function floatWav(samples: Float32Array): Buffer {
  const rate = 16_000;
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); // IEEE float
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2 * 4, 28);
  h.writeUInt16LE(2 * 4, 32);
  h.writeUInt16LE(32, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const exists = (p: string) => access(p).then(() => true, () => false);
/** ジョブのフォルダに残った、作りかけ（.part）と左右の wav */
const leftovers = async (dir: string) => (await readdir(dir)).filter((n) => n.endsWith('.part') || n.endsWith('.wav'));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** levels.f64 を、ファイルの大きさから出したフレームの数で読む（しるしの frames とくらべるのは別に確かめる） */
const levelsIn = async (path: string) => readLevels(path, (await stat(path)).size / 16);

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
      expect(JSON.parse(await readFile(p.speakers, 'utf8'))).toEqual({
        version: 2, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' }, levels: 'levels.f64', empty: { L: false, R: false },
        frames: expect.any(Number),
      });
      // 左右の音量（10ms ごと）。素材は約13.8秒
      const levels = await levelsIn(p.levels);
      expect(levels.n).toBeGreaterThan(1300);
      expect(levels.n).toBeLessThan(1400);
      expect(JSON.parse(await readFile(p.speakers, 'utf8')).frames).toBe(levels.n);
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

  it('左右の音量は、文字起こしの前に、元のファイルから計算する', async () => {
    // 右が無音の素材：右の音量は -100dB（デジタルの無音）のまま、左は話し声で大きくなる
    const job = await addJob('stereo_right_silent.wav');
    expect(await runToEnd(job)).toMatchObject({ state: 'done' });
    const levels = await levelsIn(store.paths(job.jobId).levels);
    expect(Math.max(...levels.R)).toBeLessThan(-80);
    expect(Math.max(...levels.L)).toBeGreaterThan(-40);
  });

  it.each([
    ['R', { L: false, R: true }, SAMPLE_RAW],
    ['L', { L: true, R: false }, SAMPLE_RAW_R],
  ] as const)('片側（%s）の文字起こしが空でも失敗にせず、空の結果を残して、空だった側をしるしに書く', async (side, empty, otherRaw) => {
    const calls = join(root, 'calls.txt');
    await withEnv({ FAKE_CLI_EMPTY_SIDE: side, FAKE_CLI_CALLS_FILE: calls }, async () => {
      const job = await addJob();
      expect(await runToEnd(job)).toMatchObject({ state: 'done', error: null });
      const p = store.paths(job.jobId);
      const other = side === 'L' ? 'R' : 'L';
      expect(await readFile(p.sides[side].raw, 'utf8')).toBe('');
      expect(await readFile(p.sides[other].raw, 'utf8')).toBe(await readFile(otherRaw, 'utf8'));
      expect(JSON.parse(await readFile(p.speakers, 'utf8'))).toMatchObject({ version: 2, empty });
      // 空の側のあとも、もう一方の側を文字起こしする
      expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual([p.sides.L.audio, p.sides.R.audio]);
      expect(await leftovers(p.dir)).toEqual([]);
    });
  });

  /** 左右の wav には（中身はどうあれ）書いて正常に終わり、音量を測る呼び出し（pipe:1）では scriptForPipe を動かす ffmpeg */
  async function ffmpegWith(name: string, scriptForPipe: readonly string[], timeouts?: PhaseTimeouts): Promise<JobRunner> {
    const fakeFfmpeg = join(root, name);
    await writeFile(fakeFfmpeg, [
      '#!/bin/bash',
      'for a in "$@"; do if [ "$a" = "pipe:1" ]; then',
      ...scriptForPipe,
      'fi; done',
      'for a in "$@"; do case "$a" in *.part) echo "fake wav" > "$a" ;; esac; done',
      'exit 0',
      '',
    ].join('\n'));
    await chmod(fakeFfmpeg, 0o755);
    return new JobRunner({ store, config: { ...config, ffmpegPath: fakeFfmpeg }, pid: process.pid, lockFile, lockRetryMs: 30, timeouts });
  }

  it.each([
    ['ffmpeg が失敗した', ['echo "fake ffmpeg cannot measure" >&2', 'exit 1'], 'ffmpeg で左右の音量を読み取れませんでした（終了コード 1）'],
    ['10ms 分の音も出さなかった', ['printf "abc"', 'exit 0'], '10ms のフレームが1つもありません'],
  ])('左右の音量を測れなければ（%s）、文字起こしせずに失敗にする', async (_, script, message) => {
    const calls = join(root, 'calls.txt');
    const broken = await ffmpegWith('fake-ffmpeg-levels.sh', script);
    try {
      await withEnv({ FAKE_CLI_CALLS_FILE: calls }, async () => {
        const job = await addJob();
        const rec = await runToEnd(job, broken);
        expect(rec).toMatchObject({ state: 'failed', childPid: null, error: { message: expect.stringContaining(message) } });
        if (script.includes('exit 1')) expect(rec?.error?.stderrTail).toContain('fake ffmpeg cannot measure');
        expect(await exists(calls)).toBe(false);
        const p = store.paths(job.jobId);
        expect(await exists(p.levels)).toBe(false);
        expect(await exists(p.speakers)).toBe(false);
        expect(await leftovers(p.dir)).toEqual([]);
      });
    } finally {
      await broken.shutdown();
    }
  });

  it.each([
    ['NaN', Number.NaN],
    ['無限大', Number.POSITIVE_INFINITY],
  ])('元の音声に数でない標本（%s）があれば、文字起こしせずに失敗にし、音量もしるしも残さない', async (_, bad) => {
    const calls = join(root, 'calls.txt');
    await withEnv({ FAKE_CLI_CALLS_FILE: calls }, async () => {
      // 16kHz ステレオの float の wav（1秒）。左の1つの標本だけが数でない
      const samples = new Float32Array(16_000 * 2).map((_v, k) => 0.1 * Math.sin(k / 7));
      samples[5000] = bad;
      const src = join(root, 'float.wav');
      await writeFile(src, floatWav(samples));
      const job = await addJobFor(src);
      const rec = await runToEnd(job);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('数でない値') } });
      expect(rec?.error?.message).toContain('書き出し直して');
      expect(await exists(calls)).toBe(false);
      const p = store.paths(job.jobId);
      expect(await exists(p.levels)).toBe(false);
      expect(await exists(p.speakers)).toBe(false);
      expect(await leftovers(p.dir)).toEqual([]);
    });
  });

  it('左右の音量を測る ffmpeg も、時間を過ぎたら止めて失敗にする', async () => {
    const slow = await ffmpegWith('fake-ffmpeg-slow.sh', ['sleep 30', 'exit 0'], { convertMs: 2_000, transcribeMs: 10_000 });
    try {
      const rec = await runToEnd(await addJob(), slow);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('ffmpeg で左右の音量を読み取れませんでした') } });
      expect(rec?.error?.message).toContain('たっても終わらないので止めました');
    } finally {
      await slow.shutdown();
    }
  });

  it('左右の音量は、元のファイルから 16kHz ステレオの float で測ったもの（ファイルに書いて測ったものとビットまで同じ）', async () => {
    const job = await addJob();
    expect(await runToEnd(job)).toMatchObject({ state: 'done' });
    const p = store.paths(job.jobId);
    const mark = JSON.parse(await readFile(p.speakers, 'utf8')) as { frames: number };
    const got = await readLevels(p.levels, mark.frames);
    const f32 = join(root, 'whole.f32');
    await run(FFMPEG, ['-y', ...levelsArgs(job.sourcePath).slice(0, -1), f32]);
    const bytes = await readFile(f32);
    const samples = new Float32Array(new Uint8Array(bytes).buffer);
    const powers = stereoFramePowers(samples);
    const whole = levelsFromPowers(powers.L, powers.R);
    expect(got.n).toBe(whole.n);
    expect(Array.from(got.L)).toEqual(Array.from(whole.L));
    expect(Array.from(got.R)).toEqual(Array.from(whole.R));
  });

  it('左右の標準エラーは別々のログに書き、右の失敗には右のログだけを添える', async () => {
    const message = '右の人の声の文字起こしが止まりました';
    await withEnv({ FAKE_CLI_STDERR_NOTE: '1', FAKE_CLI_FAIL_SIDE: 'R' }, async () => {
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

  it('左右とも文字起こしが空なら、失敗にして、しるしは書かない', async () => {
    await withEnv({ FAKE_CLI_EMPTY: '1' }, async () => {
      const job = await addJob();
      const rec = await runToEnd(job);
      expect(rec).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('左右とも、文字起こしの結果が空') } });
      expect(await exists(store.paths(job.jobId).speakers)).toBe(false);
    });
  });

  it('始める前に、前の試みのしるしと結果を消す（左と右のあいだで止まったものを、済んだものと取り違えない）', async () => {
    const job = await addJob();
    const p = store.paths(job.jobId);
    await writeFile(p.speakers, '{}');
    await writeFile(p.sides.L.raw, 'old');
    await writeFile(p.sides.R.raw, 'old');
    await writeFile(p.levels, 'old levels');
    await withEnv({ FAKE_CLI_FAIL_SIDE: 'L' }, async () => {
      expect(await runToEnd(job)).toMatchObject({ state: 'failed' });
    });
    expect(await exists(p.speakers)).toBe(false);
    expect(await exists(p.sides.L.raw)).toBe(false);
    expect(await exists(p.sides.R.raw)).toBe(false);
    // 音量は、この試みで計算し直したもの（前の試みのものではない）
    expect((await levelsIn(p.levels)).n).toBeGreaterThan(1000);
  });

  it('前の試みの音量は、wav に分ける前に消す（分けられなければ残らない）', async () => {
    const job = await addJob();
    const p = store.paths(job.jobId);
    await writeFile(p.levels, 'old levels');
    const broken = new JobRunner({ store, config: { ...config, ffmpegPath: '/nonexistent/ffmpeg' }, pid: process.pid, lockFile, lockRetryMs: 30 });
    try {
      expect(await runToEnd(job, broken)).toMatchObject({ state: 'failed' });
      expect(await exists(p.levels)).toBe(false);
    } finally {
      await broken.shutdown();
    }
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
      expect(await exists(p.levels)).toBe(false);
    });
  });
});

describe('levelsArgs', () => {
  it('1本目の音声（判定と同じもの）を、16kHz ステレオの f32le にして標準出力に流す（手順0bの音量と同じ作り方）', () => {
    expect(levelsArgs('/in/a.mp3')).toEqual([
      '-nostdin', '-v', 'error', ...inputArgs('/in/a.mp3'), '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '16000', '-f', 'f32le', 'pipe:1',
    ]);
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
