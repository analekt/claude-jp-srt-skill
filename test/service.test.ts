import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, copyFile, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import { hashFile, makeJobId } from '../src/jobId.js';
import type { JobError } from '../src/jobs/record.js';
import { JobRunner } from '../src/jobs/runner.js';
import type { ModelOutcome } from '../src/modelDownload.js';
import { JobStore } from '../src/jobs/store.js';
import { enterPhase, newJob } from '../src/jobs/transitions.js';
import { TranscribeService } from '../src/service.js';
import { accepted, deadPid, FAKE_CLI, FIXTURES, makeModelDir, makeTmpDir, removeDir, withEnv } from './helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';

let root: string;
let allowed: string;
let config: Config;
let store: JobStore;
let runner: JobRunner;
let service: TranscribeService;

function build(pid = process.pid): { runner: JobRunner; service: TranscribeService } {
  const r = new JobRunner({ store, config, pid, lockFile: join(config.homeDir, 'transcribe.lock'), lockRetryMs: 30 });
  return { runner: r, service: new TranscribeService({ config, store, runner: r, pid }) };
}

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  allowed = join(root, 'media');
  await copyDir(allowed);
  config = Object.freeze({
    allowedDirs: [allowed], homeDir: join(root, 'home'), cliPath: FAKE_CLI,
    modelDir: await makeModelDir(root), ffmpegPath: FFMPEG, ffprobePath: FFPROBE, binDirs: [],
  });
  store = new JobStore(join(config.homeDir, 'jobs'));
  ({ runner, service } = build());
});

afterEach(async () => {
  await runner.shutdown();
  await removeDir(root);
});

async function copyDir(dest: string): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dest, { recursive: true });
  for (const f of ['audio.wav', 'audio.m4a', 'landscape.mp4', 'rotated.mp4', 'noaudio.mp4', 'cover.mp3']) {
    await copyFile(join(FIXTURES, f), join(dest, f));
  }
}

const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);
const MEDIA = { kind: 'audio' as const, durationSec: 6.9, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };

describe('TranscribeService.start', () => {
  it('accepts an audio file and returns the job id and media info', async () => {
    const res = await accepted(service.start(join(allowed, 'audio.wav')));
    const want = makeJobId(await hashFile(join(allowed, 'audio.wav')));
    expect(res).toMatchObject({ job_id: want, reused: false, media: { kind: 'audio', width: null } });
    expect(res.media.duration_sec).toBeGreaterThan(6);
    expect(['queued', 'running', 'done']).toContain(res.state);
  });

  it('accepts a landscape video and reports its size and frame rate', async () => {
    const res = await accepted(service.start(join(allowed, 'landscape.mp4')));
    expect(res.media).toMatchObject({ kind: 'video', width: 1920, height: 1080, fps: 29.97, frame_rate: '30000/1001' });
  });

  it('refuses before doing any work: outside path, vertical video, no audio, missing model', async () => {
    expect(await codeOf(service.start('/etc/hosts'))).toBe('path_not_allowed');
    expect(await codeOf(service.start(join(allowed, 'rotated.mp4')))).toBe('vertical_video');
    expect(await codeOf(service.start(join(allowed, 'noaudio.mp4')))).toBe('unsupported_format');
    expect(await codeOf(service.start(join(allowed, 'nothing.mp3')))).toBe('file_not_found');
    await rm(join(config.modelDir, 'vocab.json'));
    expect(await codeOf(service.start(join(allowed, 'audio.wav')))).toBe('model_not_ready');
    expect(await store.list()).toEqual([]);
  });

  it('refuses on an unsupported Mac before anything else (no ffmpeg check, no model download, no job)', async () => {
    let modelAsked = 0;
    const model = {
      isReady: async () => { modelAsked += 1; return false; },
      assertFreeSpace: async () => { modelAsked += 1; },
      clearFailure: () => { modelAsked += 1; },
      progress: () => { modelAsked += 1; return null; },
    };
    const refuse = async () => {
      const { SrtError } = await import('../src/errors.js');
      throw new SrtError('unsupported_mac', 'このMacでは文字起こしができません（Intel のプロセッサ）');
    };
    const s = new TranscribeService({
      config: { ...config, ffmpegPath: '/nonexistent/ffmpeg' }, store, runner, pid: process.pid,
      model: model as never, assertMac: refuse,
    });
    expect(await codeOf(s.start(join(allowed, 'audio.wav')))).toBe('unsupported_mac');
    expect(modelAsked).toBe(0);
    expect(await store.list()).toEqual([]);
  });

  it('reports a missing ffmpeg or ffprobe as ffmpeg_not_found, with how to install it', async () => {
    for (const missing of [{ ffprobePath: join(root, 'no', 'ffprobe') }, { ffmpegPath: 'ffmpeg-not-on-path' }]) {
      config = Object.freeze({ ...config, ...missing });
      ({ runner, service } = build());
      const err = await service.start(join(allowed, 'audio.wav')).catch((e: { code?: string; message?: string }) => e);
      expect(err).toMatchObject({ code: 'ffmpeg_not_found', message: expect.stringContaining('brew install ffmpeg') });
      await runner.shutdown();
    }
    expect(await store.list()).toEqual([]);
  });

  it('finds ffmpeg installed after the server started, without a restart', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
    const bin = join(root, 'bin');
    await mkdir(bin);
    config = Object.freeze({ ...config, ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', binDirs: [bin] });
    ({ runner, service } = build());
    expect(await codeOf(service.start(join(allowed, 'audio.wav')))).toBe('ffmpeg_not_found');
    await symlink(FFMPEG, join(bin, 'ffmpeg'));
    await symlink(FFPROBE, join(bin, 'ffprobe'));
    const res = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(await service.status(res.job_id, 10)).toMatchObject({ state: 'done' });
  });

  it('in the extension, tells how to install ffmpeg without pointing to settings the user does not have', async () => {
    config = Object.freeze({ ...config, ffmpegPath: 'ffmpeg-not-on-path' });
    ({ runner, service } = build());
    await withEnv({ COHERE_SRT_LAUNCHER: 'mcpb' }, async () => {
      const err = await service.start(join(allowed, 'audio.wav')).catch((e: Error) => e);
      expect(err).toMatchObject({ code: 'ffmpeg_not_found', message: expect.stringContaining('brew install ffmpeg') });
      expect((err as Error).message).not.toContain('COHERE_SRT_FFMPEG');
      expect((err as Error).message).toContain('/usr/bin');
    });
  });

  it('reuses the finished result for the same content, even under another name', async () => {
    const first = await accepted(service.start(join(allowed, 'audio.wav')));
    await service.status(first.job_id, 10);
    await copyFile(join(allowed, 'audio.wav'), join(allowed, 'copy.wav'));
    const second = await accepted(service.start(join(allowed, 'copy.wav')));
    expect(second).toMatchObject({ job_id: first.job_id, state: 'done', reused: true });
    expect((await store.read(first.job_id))?.sourcePath).toMatch(/copy\.wav$/);
  });

  it('runs a failed job again as a new attempt', async () => {
    await withEnv({ FAKE_CLI_EXIT: '2' }, async () => {
      const first = await accepted(service.start(join(allowed, 'audio.wav')));
      expect((await service.status(first.job_id, 10)).state).toBe('failed');
    });
    const again = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(again.reused).toBe(false);
    const st = await service.status(again.job_id, 10);
    expect(st).toMatchObject({ state: 'done', attempt: 2 });
  });

  it('transcribes again when the finished result file has gone', async () => {
    const first = await accepted(service.start(join(allowed, 'audio.wav')));
    await service.status(first.job_id, 10);
    await rm(store.paths(first.job_id).raw);
    const again = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(again.reused).toBe(false);
    expect((await service.status(again.job_id, 10)).state).toBe('done');
  });

  it('remembers the size and time of the file it accepted', async () => {
    const path = join(allowed, 'audio.wav');
    const { job_id } = await accepted(service.start(path));
    const info = await stat(path);
    expect(await store.read(job_id)).toMatchObject({ sourcePath: path, sourceSize: info.size, sourceMtimeMs: info.mtimeMs });
  });

  it('stops before doing anything when the request is cancelled', async () => {
    await expect(service.start(join(allowed, 'audio.wav'), undefined, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(await store.list()).toEqual([]);
  });

  it('takes over a job whose server the registry says is gone', async () => {
    const path = join(allowed, 'audio.wav');
    const jobId = makeJobId(await hashFile(path));
    await store.write(enterPhase(newJob({ jobId, sourcePath: path, media: MEDIA, ownerPid: process.ppid, now: new Date() }), 'transcribe', new Date()));
    const s = new TranscribeService({ config, store, runner, pid: process.pid, isAlive: async () => false });
    const res = await accepted(s.start(path));
    expect(res).toMatchObject({ job_id: jobId, reused: true });
    expect((await store.read(jobId))?.ownerPid).toBe(process.pid);
    expect((await s.status(jobId, 10)).state).toBe('done');
  });

  it('does not take over a job that another live server is running', async () => {
    const path = join(allowed, 'audio.wav');
    const jobId = makeJobId(await hashFile(path));
    const media = { kind: 'audio' as const, durationSec: 6.9, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };
    await store.write(enterPhase(newJob({ jobId, sourcePath: path, media, ownerPid: process.ppid, now: new Date() }), 'transcribe', new Date()));
    const res = await accepted(service.start(path));
    expect(res).toMatchObject({ job_id: jobId, state: 'running', reused: true });
    expect((await store.read(jobId))?.ownerPid).toBe(process.ppid);
  });
});

describe('TranscribeService.status', () => {
  it('waits until the job is done', async () => {
    const { job_id } = await accepted(service.start(join(allowed, 'audio.wav')));
    const st = await service.status(job_id, 10);
    expect(st).toMatchObject({ job_id, state: 'done', progress_percent: 100, error: null });
    expect(st.message).toContain('終わりました');
  });

  it('returns at the deadline with a running estimate', async () => {
    await withEnv({ FAKE_CLI_SLEEP: '3' }, async () => {
      const { job_id } = await accepted(service.start(join(allowed, 'audio.wav')));
      const t0 = Date.now();
      const st = await service.status(job_id, 0.5);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(st.state).toMatch(/queued|running/);
      expect(st.progress_estimated).toBe(true);
    });
  });

  it('caps the wait at 50 seconds', async () => {
    expect(TranscribeService.clampWait(500)).toBe(50);
    expect(TranscribeService.clampWait(undefined)).toBe(45);
    expect(TranscribeService.clampWait(-3)).toBe(0);
  });

  it('keeps 2 seconds of the 50 for answering, so the whole call stays within 50 seconds', async () => {
    expect(TranscribeService.waitMs(50)).toBe(48_000);
    expect(TranscribeService.waitMs(500)).toBe(48_000);
    expect(TranscribeService.waitMs(undefined)).toBe(45_000);
    expect(TranscribeService.waitMs(3)).toBe(3_000);
  });

  it('shows why a job failed', async () => {
    await withEnv({ FAKE_CLI_EXIT: '5' }, async () => {
      const { job_id } = await accepted(service.start(join(allowed, 'audio.wav')));
      const st = await service.status(job_id, 10);
      expect(st).toMatchObject({ state: 'failed', progress_percent: null, error: { exit_code: 5 } });
      expect(st.error?.stderr_tail).toContain('fake failure');
    });
  });

  it('answers job_not_found for an unknown or malformed id', async () => {
    expect(await codeOf(service.status('0123456789abcdef', 0))).toBe('job_not_found');
    expect(await codeOf(service.status('../../x', 0))).toBe('job_not_found');
  });

  it('takes over a job whose server died, and finishes it', async () => {
    const path = join(allowed, 'audio.wav');
    const jobId = makeJobId(await hashFile(path));
    const media = { kind: 'audio' as const, durationSec: 6.9, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };
    await store.write(enterPhase(newJob({ jobId, sourcePath: path, media, ownerPid: await deadPid(), now: new Date() }), 'transcribe', new Date()));
    const st = await service.status(jobId, 10);
    expect(st.state).toBe('done');
  });

  it('puts back in line a job of this server that has dropped out of line', async () => {
    const path = join(allowed, 'audio.wav');
    const jobId = makeJobId(await hashFile(path));
    await store.write(enterPhase(newJob({ jobId, sourcePath: path, media: MEDIA, ownerPid: process.pid, now: new Date() }), 'transcribe', new Date()));
    expect(runner.jobsAhead(jobId)).toBeNull();
    const st = await service.status(jobId, 10);
    expect(st).toMatchObject({ state: 'done' });
  });

  it('returns by the deadline counted from when it was called', async () => {
    await withEnv({ FAKE_CLI_SLEEP: '3' }, async () => {
      const { job_id } = await accepted(service.start(join(allowed, 'audio.wav')));
      const t0 = Date.now();
      await service.status(job_id, 1);
      expect(Date.now() - t0).toBeLessThan(1_500);
    });
  });

  it('reports the queue position while another job runs first', async () => {
    await withEnv({ FAKE_CLI_SLEEP: '1' }, async () => {
      const a = await accepted(service.start(join(allowed, 'audio.wav')));
      const b = await accepted(service.start(join(allowed, 'audio.m4a')));
      const st = await service.status(b.job_id, 0);
      expect(st).toMatchObject({ state: 'queued', jobs_ahead: 1 });
      expect(st.message).toContain('前に1件');
      await service.status(a.job_id, 10);
    });
  });
});

describe('TranscribeService.recover', () => {
  it('picks up unfinished jobs left by a server that died', async () => {
    const path = join(allowed, 'audio.wav');
    const jobId = makeJobId(await hashFile(path));
    const media = { kind: 'audio' as const, durationSec: 6.9, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };
    await store.write(newJob({ jobId, sourcePath: path, media, ownerPid: await deadPid(), now: new Date() }));
    await expect(service.recover()).resolves.toBe(1);
    const rec = await runner.waitForTerminal(jobId, 10_000);
    expect(rec?.state).toBe('done');
  });

  it('keeps going when one job cannot be taken over', async () => {
    const dead = await deadPid();
    const stuck = newJob({ jobId: '00000000000000f1', sourcePath: join(allowed, 'audio.wav'), media: MEDIA, ownerPid: dead, now: new Date() });
    const fine = newJob({ jobId: '00000000000000f2', sourcePath: join(allowed, 'audio.m4a'), media: MEDIA, ownerPid: dead, now: new Date() });
    await store.write(stuck);
    await store.write(fine);
    const stuckDir = store.paths(stuck.jobId).dir;
    await chmod(stuckDir, 0o555);
    try {
      await expect(service.recover()).resolves.toBe(1);
      expect((await store.read(fine.jobId))?.ownerPid).toBe(process.pid);
    } finally {
      await chmod(stuckDir, 0o755);
    }
  });
});

describe('TranscribeService while the model is downloaded on first use', () => {
  const TOTAL = 4_341_786_917;
  type Stage = 'downloading' | 'verifying' | 'retrying' | 'waiting_other';
  function fakeModel(state: { ready?: boolean; bytes?: number; stage?: Stage; space?: Error; failWith?: JobError } = {}) {
    const calls = { clearFailure: 0 };
    let release: () => void = () => undefined;
    const done = new Promise<void>((r) => { release = r; });
    return {
      calls,
      finish: () => release(),
      model: {
        isReady: async () => state.ready ?? false,
        assertFreeSpace: async () => { if (state.space) throw state.space; },
        clearFailure: () => { calls.clearFailure += 1; },
        progress: async () => ({ stage: state.stage ?? 'downloading', downloadedBytes: state.bytes ?? 0, totalBytes: TOTAL, retryCount: 0, remainingSec: null }),
        ensure: (signal: AbortSignal) => new Promise<ModelOutcome>((resolve) => {
          if (state.failWith) return resolve({ ok: false, aborted: false, error: state.failWith });
          signal.addEventListener('abort', () => resolve({ ok: false, aborted: true }), { once: true });
          void done.then(() => resolve({ ok: true }));
        }),
      },
    };
  }
  function buildWith(model: ReturnType<typeof fakeModel>['model']) {
    runner = new JobRunner({ store, config, pid: process.pid, lockFile: join(config.homeDir, 'transcribe.lock'), lockRetryMs: 30, model });
    service = new TranscribeService({ config, store, runner, pid: process.pid, model });
  }

  it('accepts the job at once and says the model will be downloaded first', async () => {
    const fake = fakeModel();
    buildWith(fake.model);
    const t0 = Date.now();
    const res = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(res).toMatchObject({ state: 'queued', model_download_required: true });
    expect(res.message).toContain('初回だけ、文字起こしのモデル（約4.3GB）をダウンロードしてから始めます');
    expect(fake.calls.clearFailure).toBe(1);
  });

  it('says how much is left when part of the model is already there', async () => {
    buildWith(fakeModel({ bytes: 1_000_000_000 }).model);
    const res = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(res.message).toContain('ダウンロードの続き（残り約3.3GB）');
  });

  it('does not mention a download when the model is ready', async () => {
    buildWith(fakeModel({ ready: true }).model);
    const res = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(res.model_download_required).toBe(false);
    expect(res.message).not.toContain('モデル');
  });

  it('refuses with not_enough_space before making a job', async () => {
    const space = Object.assign(new Error('空き容量が足りない'), { code: 'not_enough_space' });
    const { SrtError } = await import('../src/errors.js');
    buildWith(fakeModel({ space: new SrtError('not_enough_space', space.message) }).model);
    expect(await codeOf(service.start(join(allowed, 'audio.wav')))).toBe('not_enough_space');
    expect(await store.list()).toEqual([]);
  });

  it('still needs the transcription program', async () => {
    config = Object.freeze({ ...config, cliPath: join(root, 'no-cli') });
    buildWith(fakeModel().model);
    expect(await codeOf(service.start(join(allowed, 'audio.wav')))).toBe('model_not_ready');
  });

  it('reports the download for every job waiting on it, not only the first', async () => {
    const fake = fakeModel({ bytes: 1_300_000_000 });
    buildWith(fake.model);
    await accepted(service.start(join(allowed, 'audio.wav')));
    const second = await accepted(service.start(join(allowed, 'audio.m4a')));
    const st = await service.status(second.job_id, 0);
    expect(st).toMatchObject({ state: 'queued', model_download: { downloaded_bytes: 1_300_000_000 } });
    fake.finish();
  });

  it('returns a finished result without checking the disk space for the model', async () => {
    const ready = fakeModel({ ready: true });
    ready.finish();
    buildWith(ready.model);
    const first = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(await service.status(first.job_id, 10)).toMatchObject({ state: 'done' });
    await runner.shutdown();
    const { SrtError } = await import('../src/errors.js');
    buildWith(fakeModel({ space: new SrtError('not_enough_space', '空きが足りない') }).model);
    await expect(service.start(join(allowed, 'audio.wav'))).resolves.toMatchObject({ state: 'done', reused: true });
  });

  it('passes on the code of a failed download and whether trying again can help', async () => {
    const fake = fakeModel({ failWith: { message: '文字起こしのモデルをダウンロードできませんでした（…）', exitCode: null, stderrTail: '', code: 'model_download_failed', retryable: true } });
    buildWith(fake.model);
    const { job_id } = await accepted(service.start(join(allowed, 'audio.wav')));
    expect(await service.status(job_id, 10)).toMatchObject({
      state: 'failed', model_download: null, error: { code: 'model_download_failed', retryable: true },
    });
  });

  it('reports the download in transcribe_status, keeping progress_percent for the transcription', async () => {
    const fake = fakeModel({ bytes: 1_300_000_000 });
    buildWith(fake.model);
    const { job_id } = await accepted(service.start(join(allowed, 'audio.wav')));
    const t0 = Date.now();
    const st = await service.status(job_id, 1);
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(st).toMatchObject({
      state: 'queued', progress_percent: 0,
      model_download: { stage: 'downloading', downloaded_bytes: 1_300_000_000, total_bytes: TOTAL, percent: 29, retry_count: 0, remaining_sec: null },
    });
    expect(st.message).toBe('文字起こしのモデルをダウンロードしています（1.3GB / 4.3GB、約29%）。終わると自動で文字起こしに進みます');
    fake.finish();
    expect(await service.status(job_id, 10)).toMatchObject({ state: 'done', model_download: null });
  });
});
