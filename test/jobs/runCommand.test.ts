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

  it('hands stdout to onStdout chunk by chunk instead of writing a file', async () => {
    const chunks: Buffer[] = [];
    const res = await runCommand('/bin/sh', ['-c', 'printf abc; printf def; echo oops >&2'], opts({ onStdout: (c: Buffer) => { chunks.push(c); } }));
    expect(res).toEqual({ exitCode: 0, aborted: false, timedOut: false, spawnError: null });
    expect(Buffer.concat(chunks).toString()).toBe('abcdef');
    expect(await readFile(join(root, 'err.txt'), 'utf8')).toBe('oops\n');
  });

  it('streams a large stdout completely before resolving', async () => {
    let bytes = 0;
    const res = await runCommand('/bin/sh', ['-c', 'head -c 3000000 /dev/zero'], opts({ onStdout: (c: Buffer) => { bytes += c.length; } }));
    expect(res.exitCode).toBe(0);
    expect(bytes).toBe(3_000_000);
  });

  it('stops the child and reports it when onStdout throws (the server does not crash)', async () => {
    let pid = 0;
    let calls = 0;
    const res = await runCommand('/bin/sh', ['-c', 'while :; do echo x; sleep 0.01; done'], opts({
      onSpawn: (p: number) => { pid = p; },
      onStdout: () => { calls += 1; throw new Error('bad chunk'); },
    }));
    expect(res.stdoutError).toBe('bad chunk');
    expect(res.exitCode).not.toBe(0);
    expect(calls).toBe(1);
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('after onStdout throws, drops the later chunks without calling it again', async () => {
    let calls = 0;
    // TERM is ignored, so the child keeps writing after the sink fails; it says on stderr that it wrote everything
    const script = 'trap "" TERM; i=0; while [ $i -lt 20 ]; do echo x; sleep 0.02; i=$((i+1)); done; echo finished >&2';
    const res = await runCommand('/bin/sh', ['-c', script], opts({
      onStdout: () => {
        calls += 1;
        if (calls === 2) throw new Error('second chunk is bad');
      },
    }));
    expect(res.stdoutError).toBe('second chunk is bad');
    expect(calls).toBe(2);
    expect(await readFile(join(root, 'err.txt'), 'utf8')).toBe('finished\n');
  });

  it('reports a non-Error thrown by onStdout as text', async () => {
    const res = await runCommand('/bin/sh', ['-c', 'echo x'], opts({
      onStdout: () => {
        throw 'plain text failure';
      },
    }));
    expect(res.stdoutError).toBe('plain text failure');
  });

  it('refuses both stdoutPath and onStdout', async () => {
    await expect(runCommand('/bin/sh', ['-c', 'exit 0'], opts({ stdoutPath: join(root, 'o'), onStdout: () => undefined })))
      .rejects.toThrow(/stdoutPath/);
  });
});
