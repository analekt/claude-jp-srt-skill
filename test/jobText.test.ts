import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobTextLoader } from '../src/jobText.js';
import { JobStore } from '../src/jobs/store.js';
import { enterPhase, fail, finish, newJob } from '../src/jobs/transitions.js';
import { AUDIO_MEDIA, makeRaw, makeTmpDir, removeDir, seedDoneJob } from './helpers.js';

const JOB = '0123456789abcdef';
let root: string;
let store: JobStore;
let loader: JobTextLoader;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  store = new JobStore(join(root, 'jobs'));
  loader = new JobTextLoader(store);
});

afterEach(async () => {
  await removeDir(root);
});

const job = (state: 'queued' | 'running' | 'failed') => {
  const rec = newJob({ jobId: JOB, sourcePath: join(root, 'a.wav'), media: AUDIO_MEDIA, ownerPid: process.pid, now: new Date() });
  if (state === 'queued') return rec;
  if (state === 'running') return enterPhase(rec, 'transcribe', new Date());
  return fail(rec, { message: 'x', exitCode: 1, stderrTail: '' }, new Date());
};

describe('JobTextLoader', () => {
  it('文字起こしの結果を文に分けて返す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['一つ目の文です。', '二つ目です。']) });
    const { rec, segments } = await loader.load(JOB);
    expect(rec.jobId).toBe(JOB);
    expect(segments.map((s) => [s.id, s.text])).toEqual([[1, '一つ目の文です。'], [2, '二つ目です。']]);
  });

  it('知らない受付番号は job_not_found', async () => {
    await expect(loader.load('ffffffffffffffff')).rejects.toMatchObject({ code: 'job_not_found' });
    await expect(loader.load('../etc')).rejects.toMatchObject({ code: 'job_not_found' });
  });

  it.each([
    ['queued', 'transcribe_status'],
    ['running', 'transcribe_status'],
    ['failed', 'transcribe_start'],
  ] as const)('%s のジョブは job_not_done で、次に呼ぶツールを伝える', async (state, next) => {
    await store.write(job(state));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_done' });
    expect((err as Error).message).toContain(next);
  });

  it('話者ごとに分けたジョブは、まだ読めないことをはっきり伝える（結果が無いとは言わない）', async () => {
    const rec = newJob({ jobId: JOB, sourcePath: join(root, 'a.mp3'), media: AUDIO_MEDIA, ownerPid: process.pid, now: new Date(), split: 'left_right' });
    await store.write(finish(rec, new Date()));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    // サーバーの不具合（internal_error）と取り違えないよう、種類つきで返し、1つのSRTにする呼び方を添える
    expect(err).toMatchObject({ code: 'job_not_done' });
    expect((err as Error).message).toContain('まだ');
    expect((err as Error).message).toContain('split: "none"');
  });

  it('完了しているのに結果のファイルが無ければ、transcribe_start からやり直すよう伝える', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    await rm(store.paths(JOB).raw);
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_found' });
    expect((err as Error).message).toContain('transcribe_start');
  });

  it('同じ結果は読み直さずに使い回す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    const first = await loader.load(JOB);
    expect((await loader.load(JOB)).segments).toBe(first.segments);
  });

  it('同時に読まれても、文に分けるのは1回だけ', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    const [a, b] = await Promise.all([loader.load(JOB), loader.load(JOB)]);
    expect(b.segments).toBe(a.segments);
  });

  it('読めなかったことは覚えず、次の呼び出しでは読み直す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    const raw = store.paths(JOB).raw;
    await chmod(raw, 0o000);
    try {
      await expect(loader.load(JOB)).rejects.toThrow();
    } finally {
      await chmod(raw, 0o644);
    }
    expect((await loader.load(JOB)).segments.map((s) => s.text)).toEqual(['文です。']);
  });

  it('文字起こしがやり直されて結果が変わったら、読み直す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    await loader.load(JOB);
    await writeFile(store.paths(JOB).raw, makeRaw(['別の文です。', 'もう一つ。']));
    const again = await loader.load(JOB);
    expect(again.segments.map((s) => s.text)).toEqual(['別の文です。', 'もう一つ。']);
  });
});
