import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isProcessAlive } from '../../src/jobs/lock.js';
import { killAllChildren, runCommand } from '../../src/jobs/runCommand.js';
import { makeTmpDir, removeDir } from '../helpers.js';

let root: string;
beforeEach(async () => { root = await makeTmpDir(); });
afterEach(() => removeDir(root));

const opts = (extra: Record<string, unknown> = {}) => ({
  stderrPath: join(root, 'err.txt'), signal: new AbortController().signal, ...extra,
});

describe('runCommand', () => {
  it('writes stdout to the file and reports the exit code', async () => {
    const res = await runCommand('/bin/sh', ['-c', 'echo hello; echo oops >&2; exit 3'], opts({ stdoutPath: join(root, 'out.txt') }));
    expect(res).toEqual({ exitCode: 3, aborted: false, timedOut: false, spawnError: null });
    expect(await readFile(join(root, 'out.txt'), 'utf8')).toBe('hello\n');
    expect(await readFile(join(root, 'err.txt'), 'utf8')).toBe('oops\n');
  });

  it('tells the caller the child pid as soon as it starts', async () => {
    const seen: number[] = [];
    await runCommand('/bin/sh', ['-c', 'exit 0'], opts({ onSpawn: (pid: number) => { seen.push(pid); } }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
  });

  it('stops a child that runs past its time limit, with its whole process group', async () => {
    let pid = 0;
    const t0 = Date.now();
    const res = await runCommand('/bin/sh', ['-c', 'sleep 30 & wait'], opts({ timeoutMs: 200, onSpawn: (p: number) => { pid = p; } }));
    expect(res.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('does not start when already cancelled', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const res = await runCommand('/bin/sh', ['-c', 'exit 0'], opts({ signal: ctl.signal }));
    expect(res).toMatchObject({ aborted: true, exitCode: null });
  });

  it('reports a program that cannot be started', async () => {
    const res = await runCommand(join(root, 'missing'), [], opts());
    expect(res.spawnError).toMatch(/ENOENT/);
  });

  it('killAllChildren stops every child still running (used when the server exits)', async () => {
    let pid = 0;
    const running = runCommand('/bin/sh', ['-c', 'sleep 30'], opts({ onSpawn: (p: number) => { pid = p; } }));
    while (pid === 0) await new Promise((r) => setTimeout(r, 20));
    killAllChildren();
    const res = await running;
    expect(res.exitCode).not.toBe(0);
    expect(isProcessAlive(pid)).toBe(false);
  });
});
