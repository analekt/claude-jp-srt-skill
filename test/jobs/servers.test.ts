import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { processStarted, ServerRegistry } from '../../src/jobs/servers.js';
import { deadPid, makeTmpDir, removeDir } from '../helpers.js';

let root: string;
let registry: ServerRegistry;
beforeEach(async () => {
  root = await makeTmpDir();
  registry = new ServerRegistry(join(root, 'servers'));
});
afterEach(() => removeDir(root));

describe('processStarted', () => {
  it('returns a stable start time for a live process and null for a finished one', async () => {
    const a = await processStarted(process.pid);
    expect(a).toMatch(/\d{4}$/);
    expect(await processStarted(process.pid)).toBe(a);
    expect(await processStarted(await deadPid())).toBeNull();
  });

  it('throws, rather than saying "gone", when it cannot ask ps at all', async () => {
    await expect(processStarted(process.pid, join(root, 'no-such-ps'))).rejects.toThrow();
  });
});

describe('ServerRegistry when ps fails', () => {
  it('treats a registered server as alive when it cannot tell (so nobody steals its lock or job)', async () => {
    await mkdir(join(root, 'servers'), { recursive: true });
    await writeFile(join(root, 'servers', '4242.json'), JSON.stringify({ pid: 4242, started: 'x' }));
    const flaky = new ServerRegistry(join(root, 'servers'), async () => { throw new Error('ps timed out'); });
    await expect(flaky.isAlive(4242)).resolves.toBe(true);
  });

  it('treats a server as alive when its entry exists but cannot be read', async () => {
    // 読めない項目（ここでは中身の代わりにフォルダ）。「無い」とは違うので、死んだとは決めない
    await mkdir(join(root, 'servers', '4343.json'), { recursive: true });
    await expect(registry.isAlive(4343)).resolves.toBe(true);
  });
});

describe('ServerRegistry.prune', () => {
  it('removes the entries of servers that are gone and keeps the live ones', async () => {
    await registry.register(process.pid);
    const gone = await deadPid();
    await writeFile(join(root, 'servers', `${gone}.json`), JSON.stringify({ pid: gone, started: 'whatever' }));
    await writeFile(join(root, 'servers', 'notes.txt'), 'not an entry');
    await expect(registry.prune()).resolves.toBe(1);
    expect((await readdir(join(root, 'servers'))).sort()).toEqual([`${process.pid}.json`, 'notes.txt']);
  });

  it('does nothing when there is no folder yet', async () => {
    await expect(registry.prune()).resolves.toBe(0);
  });
});

describe('ServerRegistry', () => {
  it('knows a registered live server is alive', async () => {
    await registry.register(process.pid);
    await expect(registry.isAlive(process.pid)).resolves.toBe(true);
  });

  it('treats an unregistered pid as gone, even if some process has that number', async () => {
    await expect(registry.isAlive(process.ppid)).resolves.toBe(false);
  });

  it('treats a pid now used by another process (start time differs) as gone', async () => {
    await mkdir(join(root, 'servers'), { recursive: true });
    await writeFile(join(root, 'servers', `${process.pid}.json`), JSON.stringify({ pid: process.pid, started: 'Thu Jan  1 00:00:00 1970' }));
    await expect(registry.isAlive(process.pid)).resolves.toBe(false);
  });

  it('treats a finished server as gone', async () => {
    const pid = await deadPid();
    await mkdir(join(root, 'servers'), { recursive: true });
    await writeFile(join(root, 'servers', `${pid}.json`), JSON.stringify({ pid, started: 'whatever' }));
    await expect(registry.isAlive(pid)).resolves.toBe(false);
  });

  it('ignores a damaged entry', async () => {
    await mkdir(join(root, 'servers'), { recursive: true });
    await writeFile(join(root, 'servers', `${process.pid}.json`), '{oops');
    await expect(registry.isAlive(process.pid)).resolves.toBe(false);
  });

  it('removes its own entry on unregister', async () => {
    await registry.register(process.pid);
    await registry.unregister(process.pid);
    await expect(registry.isAlive(process.pid)).resolves.toBe(false);
    await expect(registry.unregister(process.pid)).resolves.toBeUndefined();
  });

  it('writes pid and start time', async () => {
    const id = await registry.register(process.pid);
    const saved = JSON.parse(await readFile(join(root, 'servers', `${process.pid}.json`), 'utf8'));
    expect(saved).toEqual(id);
    expect(id.started).toBe(await processStarted(process.pid));
  });
});
