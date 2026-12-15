import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashModelFile } from '../src/modelHash.js';
import { makeTmpDir, removeDir } from './helpers.js';

let root: string;
beforeAll(async () => { root = await makeTmpDir(); });
afterAll(() => removeDir(root));

describe('hashModelFile', () => {
  it('matches git hash-object for a git blob sha1', async () => {
    const p = join(root, 'hello.txt');
    await writeFile(p, 'hello\n');
    const spec = { path: 'hello.txt', size: 6, kind: 'gitsha1' as const, hash: 'ce013625030ba8dba906f756967f9e9ca394464a' };
    await expect(hashModelFile(p, spec)).resolves.toBe(true);
  });

  it('checks a sha256 and rejects a single changed byte', async () => {
    const body = Buffer.alloc(300_000, 7);
    const p = join(root, 'w.bin');
    await writeFile(p, body);
    const hash = createHash('sha256').update(body).digest('hex');
    const spec = { path: 'w.bin', size: body.length, kind: 'sha256' as const, hash };
    await expect(hashModelFile(p, spec)).resolves.toBe(true);
    body[123] = 8;
    await writeFile(p, body);
    await expect(hashModelFile(p, spec)).resolves.toBe(false);
  });

  it('stops with an AbortError when the signal is aborted', async () => {
    const p = join(root, 'big.bin');
    await writeFile(p, Buffer.alloc(5_000_000));
    const spec = { path: 'big.bin', size: 5_000_000, kind: 'sha256' as const, hash: '0'.repeat(64) };
    await expect(hashModelFile(p, spec, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });
});
