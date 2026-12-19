import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '../src/config.js';
import { hashFile, makeJobId, settingsFor } from '../src/jobId.js';
import { JobRunner } from '../src/jobs/runner.js';
import { JobStore } from '../src/jobs/store.js';
import { TranscribeService, type ServiceDeps } from '../src/service.js';
import { MIXED_WARNING } from '../src/stereo/messages.js';
import { accepted, FAKE_CLI, FIXTURES, makeModelDir, makeSpeechWithHum, makeTmpDir, removeDir } from './helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';
const run = promisify(execFile);
const FILES = [
  'audio.wav', 'stereo_two_speakers.mp3', 'stereo_mixed.mp3', 'stereo_dual_mono.mp3', 'stereo_right_silent.wav', 'two_tracks.mp4',
];

let root: string;
let allowed: string;
let config: Config;
let store: JobStore;
let runner: JobRunner;
let service: TranscribeService;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
  for (const f of FILES) await copyFile(join(FIXTURES, f), join(allowed, f));
  config = Object.freeze({
    allowedDirs: [allowed], homeDir: join(root, 'home'), cliPath: FAKE_CLI,
    modelDir: await makeModelDir(root), ffmpegPath: FFMPEG, ffprobePath: FFPROBE, binDirs: [],
  });
  store = new JobStore(join(config.homeDir, 'jobs'));
  runner = new JobRunner({ store, config, pid: process.pid, lockFile: join(config.homeDir, 'transcribe.lock'), lockRetryMs: 30 });
  service = serviceWith({});
});

afterEach(async () => {
  await runner.shutdown();
  await removeDir(root);
});

function serviceWith(extra: Partial<ServiceDeps>): TranscribeService {
  return new TranscribeService({ config, store, runner, pid: process.pid, ...extra });
}

const TWO = () => join(allowed, 'stereo_two_speakers.mp3');
type Failure = { code?: string; message?: string; name?: string };
const errorOf = (p: Promise<unknown>): Promise<Failure> => p.then(() => ({}), (e: Failure) => e);

describe('transcribe_start: split を省いたとき（頼まれていない）', () => {
  it('左右に1人ずつの2人の収録なら、文字起こしを始めずに聞き、ジョブを作らない', async () => {
    const res = await service.start(TWO());
    expect(res).toMatchObject({
      state: 'needs_split_choice', source_path: TWO(),
      media: { kind: 'audio', channels: 2 }, stereo: { verdict: 'two_speakers', warning: null },
    });
    expect(res).not.toHaveProperty('job_id');
    expect(res.message).toContain('split: "left_right"');
    expect(res.message).toContain('約2倍');
    expect(await store.list()).toEqual([]);
  });

  it.each(['stereo_mixed.mp3', 'stereo_dual_mono.mp3', 'stereo_right_silent.wav', 'audio.wav'])(
    '%s は、今までどおり分けずに受け付ける（聞かない）', async (file) => {
      const path = join(allowed, file);
      const res = await accepted(service.start(path));
      expect(res).toMatchObject({ split: 'none', stereo: null, job_id: makeJobId(await hashFile(path)) });
      expect(await service.status(res.job_id, 10)).toMatchObject({ state: 'done', split: 'none' });
    },
  );

  it('左右を調べられなかったら、分けずに進める', async () => {
    const s = serviceWith({ inspectStereo: async () => { throw new Error('左右の音量を読み取れませんでした（ffmpeg: 壊れています）'); } });
    expect(await accepted(s.start(TWO()))).toMatchObject({ split: 'none', stereo: null });
  });

  it('取り消されたら、左右を調べている途中でも止め、ジョブを作らない', async () => {
    const ctl = new AbortController();
    const s = serviceWith({
      inspectStereo: async () => {
        ctl.abort();
        throw Object.assign(new Error('取り消されました'), { name: 'AbortError' });
      },
    });
    expect(await errorOf(s.start(TWO(), undefined, ctl.signal))).toMatchObject({ name: 'AbortError' });
    expect(await store.list()).toEqual([]);
  });
});

describe('transcribe_start: split: "none"', () => {
  it('左右を調べずに分けない。ジョブ id は今までと同じ', async () => {
    let asked = 0;
    const s = serviceWith({ inspectStereo: async () => { asked += 1; throw new Error('呼ばれないはず'); } });
    const res = await accepted(s.start(TWO(), 'none'));
    expect(res).toMatchObject({ split: 'none', stereo: null, job_id: makeJobId(await hashFile(TWO())) });
    expect(asked).toBe(0);
  });
});

describe('transcribe_start: split: "left_right"（頼まれた）', () => {
  it('左右を別々に文字起こしする、分けないものとは別のジョブにする', async () => {
    const res = await accepted(service.start(TWO(), 'left_right'));
    const hash = await hashFile(TWO());
    expect(res).toMatchObject({
      job_id: makeJobId(hash, settingsFor('left_right')), split: 'left_right', reused: false,
      stereo: { verdict: 'two_speakers', warning: null },
    });
    expect(res.job_id).not.toBe(makeJobId(hash));
    expect(res.message).toContain('約2倍');
    expect(await service.status(res.job_id, 10)).toMatchObject({ state: 'done', split: 'left_right' });
    expect(await store.read(res.job_id)).toMatchObject({ version: 2, split: 'left_right' });
  });

  it('左右の分かれ方がはっきりしなければ、「うまく分けられないかもしれません」と添えて受け付ける', async () => {
    const res = await accepted(service.start(join(allowed, 'stereo_mixed.mp3'), 'left_right'));
    expect(res).toMatchObject({ split: 'left_right', stereo: { verdict: 'mixed_stereo', warning: MIXED_WARNING } });
    expect(res.message).toContain('うまく分けられないかもしれません');
  });

  it.each([
    ['stereo_dual_mono.mp3', 'not_two_speakers', 'ほぼ同じ音'],
    ['stereo_right_silent.wav', 'not_two_speakers', '右には話し声が入っていない'],
    ['audio.wav', 'not_stereo', 'モノラル'],
    ['two_tracks.mp4', 'not_stereo', 'モノラル'],
  ])('%s は %s で断り、ジョブを作らない', async (file, code, text) => {
    const err = await errorOf(service.start(join(allowed, file), 'left_right'));
    expect(err).toMatchObject({ code, message: expect.stringContaining(text) });
    expect(err.message).toContain('split を "none"');
    expect(await store.list()).toEqual([]);
  });

  it('5.1チャンネルの音声は not_stereo で断り、頼まれていなければ今までどおり分けずに受け付ける', async () => {
    const six = join(allowed, 'six_channels.wav');
    await run(FFMPEG, [
      '-v', 'error', '-y', '-i', join(FIXTURES, 'audio.wav'), '-af', 'pan=5.1|FL=c0|FR=c0|FC=c0|LFE=c0|BL=c0|BR=c0', '-c:a', 'pcm_s16le', six,
    ]);
    const err = await errorOf(service.start(six, 'left_right'));
    expect(err).toMatchObject({ code: 'not_stereo', message: expect.stringContaining('6チャンネルの音声') });
    expect(await store.list()).toEqual([]);
    expect(await accepted(service.start(six))).toMatchObject({ split: 'none', stereo: null, media: { channels: 6 } });
  });

  it('1人の声と、空いた側の一定のハムだけのファイルは、提案せずに受け付け、分けるよう頼まれたら断る', async () => {
    const hum = join(allowed, 'speech_hum.wav');
    await makeSpeechWithHum(FFMPEG, hum, -40);
    expect(await accepted(service.start(hum))).toMatchObject({ split: 'none', stereo: null });
    const err = await errorOf(service.start(hum, 'left_right'));
    expect(err).toMatchObject({ code: 'not_two_speakers', message: expect.stringContaining('右には話し声が入っていない') });
    expect(err.message).toContain('ほぼ一定の雑音');
  });

  it('左右を調べられなければ unsupported_format で断る（分けずに進めることはしない）', async () => {
    const s = serviceWith({ inspectStereo: async () => { throw new Error('左右の音量を読み取れませんでした（ffmpeg: 壊れています）'); } });
    const err = await errorOf(s.start(TWO(), 'left_right'));
    expect(err).toMatchObject({ code: 'unsupported_format', message: expect.stringContaining('読み取れませんでした') });
    expect(await store.list()).toEqual([]);
  });

  it('同じファイルをもう一度頼むと、残っている結果を使う', async () => {
    const first = await accepted(service.start(TWO(), 'left_right'));
    await service.status(first.job_id, 10);
    const again = await accepted(service.start(TWO(), 'left_right'));
    expect(again).toMatchObject({ job_id: first.job_id, state: 'done', reused: true, split: 'left_right' });
    expect(again.message).toContain('残っていた');
  });

  it('右の結果が消えていたら、使い回さずにやり直す', async () => {
    const first = await accepted(service.start(TWO(), 'left_right'));
    await service.status(first.job_id, 10);
    await rm(store.paths(first.job_id).sides.R.raw);
    const again = await accepted(service.start(TWO(), 'left_right'));
    expect(again).toMatchObject({ job_id: first.job_id, reused: false });
    expect(await service.status(again.job_id, 10)).toMatchObject({ state: 'done', attempt: 2 });
  });

  it('手順1の版で済んだジョブ（speakers.json が version 1 で、音量が無い）は、使い回さずにやり直して音量を作る', async () => {
    const first = await accepted(service.start(TWO(), 'left_right'));
    await service.status(first.job_id, 10);
    const p = store.paths(first.job_id);
    await rm(p.levels);
    await writeFile(p.speakers, `${JSON.stringify({ version: 1, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' } })}\n`);
    const again = await accepted(service.start(TWO(), 'left_right'));
    expect(again).toMatchObject({ job_id: first.job_id, reused: false });
    expect(await service.status(again.job_id, 10)).toMatchObject({ state: 'done', attempt: 2 });
    expect(JSON.parse(await readFile(p.speakers, 'utf8'))).toMatchObject({ version: 2 });
    expect(await stat(p.levels).then((s) => s.size > 0)).toBe(true);
  });

  it('音量が途中で切れていたら（しるしのフレームの数に足りない）、使い回さずに文字起こしし直す', async () => {
    const first = await accepted(service.start(TWO(), 'left_right'));
    await service.status(first.job_id, 10);
    const p = store.paths(first.job_id);
    const whole = await readFile(p.levels);
    await writeFile(p.levels, whole.subarray(0, whole.length - 16));
    const again = await accepted(service.start(TWO(), 'left_right'));
    expect(again).toMatchObject({ job_id: first.job_id, reused: false });
    expect(await service.status(again.job_id, 10)).toMatchObject({ state: 'done', attempt: 2 });
    expect((await stat(p.levels)).size).toBe(whole.length);
  });

  it('音量のファイルが大きさはそのままで壊れていたら（数でない値）、使い回さずに文字起こしし直す', async () => {
    const first = await accepted(service.start(TWO(), 'left_right'));
    await service.status(first.job_id, 10);
    const p = store.paths(first.job_id);
    const whole = await readFile(p.levels);
    const broken = Buffer.from(whole);
    broken.writeDoubleLE(Number.NaN, 8);
    await writeFile(p.levels, broken);
    const again = await accepted(service.start(TWO(), 'left_right'));
    expect(again).toMatchObject({ job_id: first.job_id, reused: false });
    expect(await service.status(again.job_id, 10)).toMatchObject({ state: 'done', attempt: 2 });
    expect(await readFile(p.levels)).toEqual(whole);
  });

  it('音量が消えていたら、使い回さずにやり直す', async () => {
    const first = await accepted(service.start(TWO(), 'left_right'));
    await service.status(first.job_id, 10);
    await rm(store.paths(first.job_id).levels);
    const again = await accepted(service.start(TWO(), 'left_right'));
    expect(again).toMatchObject({ job_id: first.job_id, reused: false });
  });
});
