import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobStore } from '../../src/jobs/store.js';
import { finish, newJob } from '../../src/jobs/transitions.js';
import { makeTmpDir, removeDir } from '../helpers.js';

const media = { kind: 'audio' as const, durationSec: 60, width: null, height: null, fps: null, frameRate: null, rotation: 0 };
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

  it('refuses an id that is not a job id, so it cannot reach outside the folder', () => {
    expect(() => store.paths('../../etc')).toThrow(expect.objectContaining({ code: 'job_not_found' }));
  });

  it('gives the file names the later steps rely on', () => {
    const p = store.paths('0123456789abcdef');
    expect(p.raw).toBe(join(root, 'jobs', '0123456789abcdef', 'cohere_raw.txt'));
    expect(p.log).toBe(join(root, 'jobs', '0123456789abcdef', 'cohere_log.txt'));
    expect(p.audio).toBe(join(root, 'jobs', '0123456789abcdef', 'audio.wav'));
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
