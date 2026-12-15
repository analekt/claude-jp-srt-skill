import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashFile, isJobId, makeJobId, TRANSCRIBE_SETTINGS } from '../src/jobId.js';
import { makeTmpDir, removeDir } from './helpers.js';

let dir: string;
beforeAll(async () => {
  dir = await makeTmpDir();
  await writeFile(join(dir, 'a.mp3'), 'same content');
  await writeFile(join(dir, 'b.mp3'), 'same content');
  await writeFile(join(dir, 'c.mp3'), 'other content');
});
afterAll(() => removeDir(dir));

describe('hashFile', () => {
  it('returns the SHA-256 of the whole file', async () => {
    const want = createHash('sha256').update('same content').digest('hex');
    await expect(hashFile(join(dir, 'a.mp3'))).resolves.toBe(want);
  });

  it('stops reading when the request is cancelled', async () => {
    await expect(hashFile(join(dir, 'a.mp3'), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects for a file that cannot be read', async () => {
    await expect(hashFile(join(dir, 'missing.mp3'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('makeJobId', () => {
  it('gives the same id for the same content wherever the file is', async () => {
    const a = makeJobId(await hashFile(join(dir, 'a.mp3')));
    const b = makeJobId(await hashFile(join(dir, 'b.mp3')));
    const c = makeJobId(await hashFile(join(dir, 'c.mp3')));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(isJobId(a)).toBe(true);
  });

  it('changes when the transcription settings change, so old results are not reused', () => {
    const h = 'f'.repeat(64);
    expect(makeJobId(h)).not.toBe(makeJobId(h, { ...TRANSCRIBE_SETTINGS, mode: 'clean' }));
  });
});

describe('isJobId', () => {
  it('accepts only 16 lower-case hex digits, so an id can never reach outside the job folder', () => {
    expect(isJobId('0123456789abcdef')).toBe(true);
    expect(isJobId('../../etc/passwd')).toBe(false);
    expect(isJobId('0123456789ABCDEF')).toBe(false);
    expect(isJobId('0123')).toBe(false);
  });
});
