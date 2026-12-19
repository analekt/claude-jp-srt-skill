import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobStore, resultFiles } from '../../src/jobs/store.js';
import { finish, newJob } from '../../src/jobs/transitions.js';
import { makeTmpDir, removeDir } from '../helpers.js';

const media = { kind: 'audio' as const, durationSec: 60, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };
const job = (id: string) => newJob({ jobId: id, sourcePath: '/a/x.mp3', media, ownerPid: 1, now: new Date(0) });

let root: string;
let store: JobStore;
beforeEach(async () => {
  root = await makeTmpDir();
  store = new JobStore(join(root, 'jobs'));
});
afterEach(() => removeDir(root));

describe('JobStore', () => {
  it('writes and reads a record back', async () => {
    const rec = job('0123456789abcdef');
    await store.write(rec);
    await expect(store.read(rec.jobId)).resolves.toEqual(rec);
  });

  it('overwrites atomically and leaves no temp files', async () => {
    const rec = job('0123456789abcdef');
    await store.write(rec);
    await store.write(finish(rec, new Date(1000)));
    await expect(store.read(rec.jobId)).resolves.toMatchObject({ state: 'done' });
    const files = await readdir(store.paths(rec.jobId).dir);
    expect(files).toEqual(['job.json']);
  });

  it('returns null for a job that does not exist', async () => {
    await expect(store.read('aaaaaaaaaaaaaaaa')).resolves.toBeNull();
  });

  it('returns null for a damaged record instead of crashing', async () => {
    const dir = store.paths('bbbbbbbbbbbbbbbb').dir;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'job.json'), '{"version":1,"jobId":');
    await expect(store.read('bbbbbbbbbbbbbbbb')).resolves.toBeNull();
    await writeFile(join(dir, 'job.json'), '{"version":1}');
    await expect(store.read('bbbbbbbbbbbbbbbb')).resolves.toBeNull();
  });

  it('reads a record written by v0.1.0 (no split, no channel count) as a single transcription', async () => {
    const dir = store.paths('cccccccccccccccc').dir;
    await mkdir(dir, { recursive: true });
    const { split: _split, ...old } = finish(job('cccccccccccccccc'), new Date(1000));
    const { channels: _channels, ...oldMedia } = old.media;
    await writeFile(join(dir, 'job.json'), JSON.stringify({ ...old, media: oldMedia }));
    await expect(store.read('cccccccccccccccc')).resolves.toMatchObject({ version: 1, split: 'none', state: 'done', media: { channels: null } });
  });

  it('writes and reads back a job split by speaker', async () => {
    const rec = newJob({ jobId: 'dddddddddddddddd', sourcePath: '/a/x.mp3', media, ownerPid: 1, now: new Date(0), split: 'left_right' });
    await store.write(rec);
    await expect(store.read(rec.jobId)).resolves.toEqual(rec);
  });

  it('ignores a record whose version does not match how it is split', async () => {
    const dir = store.paths('eeeeeeeeeeeeeeee').dir;
    await mkdir(dir, { recursive: true });
    const rec = job('eeeeeeeeeeeeeeee');
    await writeFile(join(dir, 'job.json'), JSON.stringify({ ...rec, split: 'left_right' }));
    await expect(store.read(rec.jobId)).resolves.toBeNull();
    await writeFile(join(dir, 'job.json'), JSON.stringify({ ...rec, version: 2 }));
    await expect(store.read(rec.jobId)).resolves.toBeNull();
  });

  it('refuses an id that is not a job id, so it cannot reach outside the folder', () => {
    expect(() => store.paths('../../etc')).toThrow(expect.objectContaining({ code: 'job_not_found' }));
  });

  it('gives the file names the later steps rely on', () => {
    const p = store.paths('0123456789abcdef');
    expect(p.raw).toBe(join(root, 'jobs', '0123456789abcdef', 'cohere_raw.txt'));
    expect(p.log).toBe(join(root, 'jobs', '0123456789abcdef', 'cohere_log.txt'));
    expect(p.audio).toBe(join(root, 'jobs', '0123456789abcdef', 'audio.wav'));
    const dir = join(root, 'jobs', '0123456789abcdef');
    expect(p.sides.L).toEqual({ audio: join(dir, 'audio.L.wav'), raw: join(dir, 'cohere_raw.L.txt'), log: join(dir, 'cohere_log.L.txt') });
    expect(p.sides.R).toEqual({ audio: join(dir, 'audio.R.wav'), raw: join(dir, 'cohere_raw.R.txt'), log: join(dir, 'cohere_log.R.txt') });
    expect(p.speakers).toBe(join(dir, 'speakers.json'));
  });

  it('names the files that make a finished result: the transcript, or for a split job the two transcripts and speakers.json', () => {
    const p = store.paths('0123456789abcdef');
    expect(resultFiles(job('0123456789abcdef'), p)).toEqual([p.raw]);
    const split = newJob({ jobId: '0123456789abcdef', sourcePath: '/a/x.mp3', media, ownerPid: 1, now: new Date(0), split: 'left_right' });
    expect(resultFiles(split, p)).toEqual([p.speakers, p.sides.L.raw, p.sides.R.raw]);
  });

  it('lists every readable job', async () => {
    await store.write(job('0123456789abcdef'));
    await store.write(job('fedcba9876543210'));
    await mkdir(join(root, 'jobs', 'not-a-job'), { recursive: true });
    const ids = (await store.list()).map((r) => r.jobId).sort();
    expect(ids).toEqual(['0123456789abcdef', 'fedcba9876543210']);
  });

  it('lists nothing before the first job', async () => {
    await expect(store.list()).resolves.toEqual([]);
  });
});
