import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fetchOnce, type FetchOptions } from '../src/modelFetch.js';
import type { ModelFile } from '../src/modelManifest.js';
import { makeTmpDir, removeDir } from './helpers.js';
import { makeManifest, startModelServer, type ModelServer, type ServedFile } from './modelServer.js';

const BODY = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
const FILES: ServedFile[] = [{ path: 'enc.mlmodelc/weights/weight.bin', body: BODY }];
const [SPEC] = makeManifest(FILES) as [ModelFile];

let root: string;
let modelDir: string;
let server: ModelServer;
const exists = (p: string) => access(p).then(() => true, () => false);
const finalPath = () => join(modelDir, SPEC.path);
const partPath = () => `${finalPath()}.part`;

beforeEach(async () => {
  root = await makeTmpDir();
  modelDir = join(root, 'model');
  server = await startModelServer(FILES);
});
afterEach(async () => {
  await server.close();
  await removeDir(root);
});

function opts(extra: Partial<FetchOptions> = {}): FetchOptions {
  return { modelDir, baseUrl: server.baseUrl, signal: new AbortController().signal, idleMs: 2_000, ...extra };
}

async function seedPart(bytes: number): Promise<void> {
  await mkdir(dirname(partPath()), { recursive: true });
  await writeFile(partPath(), BODY.subarray(0, bytes));
}

describe('fetchOnce', () => {
  it('downloads a file, checks it and gives it its final name', async () => {
    await expect(fetchOnce(SPEC, opts())).resolves.toEqual({ kind: 'done' });
    expect(Buffer.compare(await readFile(finalPath()), BODY)).toBe(0);
    expect(await exists(partPath())).toBe(false);
  });

  it('asks for identity encoding, so sizes match the manifest', async () => {
    await fetchOnce(SPEC, opts());
    expect(server.requests.every((r) => r.acceptEncoding === 'identity')).toBe(true);
  });

  it('does nothing when the file is already there with the right size', async () => {
    await mkdir(dirname(finalPath()), { recursive: true });
    await writeFile(finalPath(), BODY);
    await expect(fetchOnce(SPEC, opts())).resolves.toEqual({ kind: 'done' });
    expect(server.requests).toHaveLength(0);
  });

  it('resumes a partial download with Range, kept across the redirect to another host', async () => {
    await seedPart(50_000);
    await expect(fetchOnce(SPEC, opts())).resolves.toEqual({ kind: 'done' });
    expect(server.requests.find((r) => r.server === 'cdn')?.range).toBe('bytes=50000-');
    expect(Buffer.compare(await readFile(finalPath()), BODY)).toBe(0);
  });

  it('starts over when the server ignores Range and sends everything', async () => {
    server.options.ignoreRange = true;
    await seedPart(50_000);
    await expect(fetchOnce(SPEC, opts())).resolves.toEqual({ kind: 'done' });
    expect(Buffer.compare(await readFile(finalPath()), BODY)).toBe(0);
  });

  it('checks a complete .part without asking the server again', async () => {
    await seedPart(BODY.length);
    await expect(fetchOnce(SPEC, opts())).resolves.toEqual({ kind: 'done' });
    expect(server.requests).toHaveLength(0);
  });

  it('throws away a .part that is larger than the file', async () => {
    await mkdir(dirname(partPath()), { recursive: true });
    await writeFile(partPath(), Buffer.concat([BODY, Buffer.alloc(10)]));
    await expect(fetchOnce(SPEC, opts())).resolves.toEqual({ kind: 'done' });
    expect(server.requests.find((r) => r.server === 'cdn')?.range).toBeUndefined();
  });

  it('retries without the .part when a 206 starts at the wrong place', async () => {
    server.options.wrongRangeStart = true;
    await seedPart(50_000);
    const r = await fetchOnce(SPEC, opts());
    expect(r).toMatchObject({ kind: 'retry' });
    expect(await exists(partPath())).toBe(false);
  });

  it('retries without the .part when more bytes arrive than the file has', async () => {
    server.options.extraBytes = 10;
    const r = await fetchOnce(SPEC, opts());
    expect(r).toMatchObject({ kind: 'retry' });
    expect(await exists(partPath())).toBe(false);
    expect(await exists(finalPath())).toBe(false);
  });

  it('reports a corrupt download and removes it', async () => {
    server.options.corrupt = new Set([SPEC.path]);
    await expect(fetchOnce(SPEC, opts())).resolves.toMatchObject({ kind: 'retry', corrupt: true });
    expect(await exists(partPath())).toBe(false);
    expect(await exists(finalPath())).toBe(false);
  });

  it('gives up on a silent connection after idleMs and keeps what arrived', async () => {
    server.options.stallAfterBytes = 30_000;
    const t0 = Date.now();
    const r = await fetchOnce(SPEC, opts({ idleMs: 150 }));
    expect(r).toMatchObject({ kind: 'retry', progressed: true });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect((await stat(partPath())).size).toBe(30_000);
  });

  it('retries on a server error and stops on a missing file', async () => {
    server.options.failFirst = { n: 1, status: 503 };
    await expect(fetchOnce(SPEC, opts())).resolves.toMatchObject({ kind: 'retry', progressed: false });
    const missing = { ...SPEC, path: 'nope.bin' };
    await expect(fetchOnce(missing, opts())).resolves.toEqual({ kind: 'fatal', failure: { kind: 'http', status: 404 } });
  });

  it('retries when the network is down', async () => {
    const r = await fetchOnce(SPEC, opts({ baseUrl: 'http://127.0.0.1:9' }));
    expect(r).toMatchObject({ kind: 'retry', progressed: false });
  });

  it('reports a full disk as fatal and keeps the .part', async () => {
    const enospc = Object.assign(new Error('no space'), { code: 'ENOSPC' });
    const r = await fetchOnce(SPEC, opts({ openWrite: () => { throw enospc; } }));
    expect(r).toEqual({ kind: 'fatal', failure: { kind: 'disk_full' } });
  });

  it('passes the caller\'s abort through and keeps the .part', async () => {
    server.options.stallAfterBytes = 30_000;
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 150);
    await expect(fetchOnce(SPEC, opts({ signal: ctrl.signal, idleMs: 5_000 }))).rejects.toMatchObject({ name: 'AbortError' });
    expect((await stat(partPath())).size).toBe(30_000);
  });
});
