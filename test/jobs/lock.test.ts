import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clearOwnLeftovers, isProcessAlive, releaseLock, tryAcquireLock } from '../../src/jobs/lock.js';
import { deadPid, makeTmpDir, removeDir } from '../helpers.js';

let root: string;
let file: string;
beforeEach(async () => {
  root = await makeTmpDir();
  file = join(root, 'transcribe.lock');
});
afterEach(() => removeDir(root));

const exists = (p: string) => access(p).then(() => true, () => false);

describe('isProcessAlive', () => {
  it('tells a live process from a finished one', async () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(await deadPid())).toBe(false);
  });
});

describe('transcription lock (one per Mac, shared between servers)', () => {
  it('lets the first server in and keeps the second out while the first is alive', async () => {
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
    await expect(tryAcquireLock(file, process.ppid)).resolves.toBe(false);
    expect((await readFile(file, 'utf8')).trim()).toBe(String(process.pid));
  });

  it('takes over a lock with its own number, left by an earlier process that had the same pid', async () => {
    // 処理の前にしかロックを取りにいかないので、自分の番号のロックは前のプロセスの残り
    await writeFile(file, `${process.pid}\n`);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
  });

  it('takes over a lock left by a server that died', async () => {
    await writeFile(file, String(await deadPid()));
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
  });

  it('takes over an old lock file with junk in it', async () => {
    await writeFile(file, 'garbage');
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
  });

  it('does not take a lock that another server has just created and not yet written', async () => {
    await writeFile(file, '');
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(false);
  });

  it('asks the caller whether the holder is alive (server registry, not just the pid)', async () => {
    await writeFile(file, String(process.ppid));
    const alive = async () => false;
    await expect(tryAcquireLock(file, process.pid, { isAlive: alive })).resolves.toBe(true);
  });

  it('does not take a lock it cannot read (an I/O error is "cannot tell", not "dead")', async () => {
    // 読めないロック（ここでは中身の代わりにフォルダ）。古くても、持ち主が死んだとは決めない
    await mkdir(file);
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(file, old, old);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(false);
  });

  it('treats a failing liveness check as "alive"', async () => {
    await writeFile(file, String(process.ppid));
    const boom = async (): Promise<boolean> => { throw new Error('ps failed'); };
    await expect(tryAcquireLock(file, process.pid, { isAlive: boom })).resolves.toBe(false);
    expect((await readFile(file, 'utf8')).trim()).toBe(String(process.ppid));
  });

  it('lets only one server clean up a stale lock at a time, however long the clean-up takes', async () => {
    await writeFile(file, String(await deadPid()));
    await writeFile(`${file}.guard`, String(process.ppid));
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(false);
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(`${file}.guard`, old, old);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(false);
  });

  it('removes a guard left by a server that died while cleaning up', async () => {
    await writeFile(file, String(await deadPid()));
    await writeFile(`${file}.guard`, String(await deadPid()));
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
    await expect(exists(`${file}.guard`)).resolves.toBe(false);
  });

  it('removes an unreadable guard only after a long time', async () => {
    await writeFile(file, String(await deadPid()));
    await writeFile(`${file}.guard`, '');
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(false);
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(`${file}.guard`, old, old);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
  });

  it('two servers racing for a stale lock: exactly one wins', async () => {
    await writeFile(file, String(await deadPid()));
    const results = await Promise.all([
      tryAcquireLock(file, 111111, { isAlive: async (p) => p === 111111 || p === 222222 }),
      tryAcquireLock(file, 222222, { isAlive: async (p) => p === 111111 || p === 222222 }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('releases only its own lock', async () => {
    await tryAcquireLock(file, process.ppid);
    await releaseLock(file, process.pid);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(false);
    await releaseLock(file, process.ppid);
    await expect(tryAcquireLock(file, process.pid)).resolves.toBe(true);
  });

  it('does not fail when releasing a lock that is already gone', async () => {
    await expect(releaseLock(file, process.pid)).resolves.toBeUndefined();
  });
});

describe('clearOwnLeftovers (at startup, before this process takes any lock)', () => {
  it('removes locks and guards that carry this process number, left by an earlier process with the same pid', async () => {
    const other = join(root, 'model-download.lock');
    await writeFile(file, `${process.pid}\n`);
    await writeFile(`${file}.guard`, `${process.pid}\n`);
    await writeFile(other, `${process.ppid}\n`);
    await clearOwnLeftovers([file, other], process.pid);
    expect(await exists(file)).toBe(false);
    expect(await exists(`${file}.guard`)).toBe(false);
    // ほかのサーバーのロックには触らない
    expect(await exists(other)).toBe(true);
  });

  it('leaves the lock alone while another server holds the guard (it is taking the lock over)', async () => {
    await writeFile(file, `${process.pid}\n`);
    await writeFile(`${file}.guard`, `${process.ppid}\n`);
    await clearOwnLeftovers([file], process.pid);
    expect(await exists(file)).toBe(true);
    expect((await readFile(`${file}.guard`, 'utf8')).trim()).toBe(String(process.ppid));
  });

  it('does nothing when there is no lock', async () => {
    await expect(clearOwnLeftovers([file], process.pid)).resolves.toBeUndefined();
  });
});
