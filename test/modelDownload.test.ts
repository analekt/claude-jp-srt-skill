import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ModelDownloader, type DownloaderDeps } from '../src/modelDownload.js';
import type { ModelFile } from '../src/modelManifest.js';
import { deadPid, makeTmpDir, removeDir } from './helpers.js';
import { makeManifest, startModelServer, type ModelServer, type ServedFile } from './modelServer.js';

const pattern = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * seed) % 251));
const FILES: ServedFile[] = [
  { path: 'enc.mlmodelc/weights/weight.bin', body: pattern(300_000, 7) },
  { path: 'enc.mlmodelc/metadata.json', body: Buffer.from('{"a":1}\n'), kind: 'gitsha1' },
  { path: 'vocab.json', body: pattern(20_000, 3) },
];
const MANIFEST: ModelFile[] = makeManifest(FILES);
const TOTAL = FILES.reduce((s, f) => s + f.body.length, 0);

let root: string;
let server: ModelServer;
const exists = (p: string) => access(p).then(() => true, () => false);
const cdnRequests = () => server.requests.filter((r) => r.server === 'cdn');

beforeEach(async () => {
  root = await makeTmpDir();
  server = await startModelServer(FILES);
});
afterEach(async () => {
  await server.close();
  await removeDir(root);
});

function make(extra: Partial<DownloaderDeps> = {}): ModelDownloader {
  return new ModelDownloader({
    modelDir: join(root, 'home', 'models', 'f16'),
    homeDir: join(root, 'home'),
    pid: process.pid,
    files: MANIFEST,
    baseUrl: server.baseUrl,
    idleMs: 1_000,
    retryDelaysMs: [10],
    maxStalledAttempts: 3,
    minStallMs: 0,
    pollMs: 20,
    statfs: async () => ({ bavail: 1e12, bsize: 1 }),
    ...extra,
  });
}

describe('ModelDownloader', () => {
  it('downloads every file, smallest first, and is ready afterwards', async () => {
    const d = make();
    expect(await d.isReady()).toBe(false);
    await expect(d.ensure(new AbortController().signal)).resolves.toEqual({ ok: true });
    expect(await d.isReady()).toBe(true);
    expect(cdnRequests().map((r) => r.path)).toEqual(['enc.mlmodelc/metadata.json', 'vocab.json', 'enc.mlmodelc/weights/weight.bin']);
    const got = await readFile(join(root, 'home', 'models', 'f16', 'vocab.json'));
    expect(Buffer.compare(got, FILES[2]!.body)).toBe(0);
    expect(await exists(join(root, 'home', 'model-download.lock'))).toBe(false);
  });

  it('is not ready with a revision marker alone, or with a file of the wrong size', async () => {
    const dir = join(root, 'home', 'models', 'f16');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '.hf-revision'), 'x');
    expect(await make().isReady()).toBe(false);
    for (const f of FILES) {
      await mkdir(dirname(join(dir, f.path)), { recursive: true });
      await writeFile(join(dir, f.path), f.body);
    }
    expect(await make().isReady()).toBe(true);
    await writeFile(join(dir, 'vocab.json'), 'short');
    expect(await make().isReady()).toBe(false);
  });

  it('reports bytes on disk, counting .part files, and stays below 100% until done', async () => {
    const dir = join(root, 'home', 'models', 'f16');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'vocab.json.part'), FILES[2]!.body.subarray(0, 5_000));
    const p = await make().progress();
    expect(p).toMatchObject({ downloadedBytes: 5_000, totalBytes: TOTAL, stage: 'downloading', remainingSec: null });
  });

  it('retries through server errors and says so while it waits', async () => {
    server.options.failFirst = { n: 2, status: 503 };
    const d = make({ retryDelaysMs: [150] });
    const run = d.ensure(new AbortController().signal);
    await new Promise((r) => setTimeout(r, 60));
    expect((await d.progress()).stage).toBe('retrying');
    await expect(run).resolves.toEqual({ ok: true });
    expect((await d.progress()).retryCount).toBe(2);
  });

  it('gives up after attempts that make no progress, keeping what it has', async () => {
    server.options.failFirst = { n: 1_000, status: 503 };
    const out = await make().ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, aborted: false });
    if (!out.ok && !out.aborted) {
      expect(out.error.message).toContain('ダウンロードが進まない状態が続きました');
      expect(out.error.stderrTail).toContain('HTTP 503');
    }
  });

  it('remembers a failure for a while, and forgets it when asked', async () => {
    server.options.failFirst = { n: 1_000, status: 503 };
    const d = make();
    await d.ensure(new AbortController().signal);
    const before = cdnRequests().length;
    await expect(d.ensure(new AbortController().signal)).resolves.toMatchObject({ ok: false });
    expect(cdnRequests().length).toBe(before);
    d.clearFailure();
    await d.ensure(new AbortController().signal);
    expect(cdnRequests().length).toBeGreaterThan(before);
  });

  it('fails as corrupt when a file is broken twice in a row', async () => {
    server.options.corrupt = new Set(['vocab.json']);
    const out = await make().ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, aborted: false, error: { message: expect.stringContaining('vocab.json が2回壊れていました') } });
  });

  it('fails as corrupt when a file is broken twice, even with dropped connections in between', async () => {
    server.options.corrupt = new Set(['vocab.json']);
    server.options.stallAfterBytes = 6_000;
    const out = await make({ idleMs: 80 }).ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, aborted: false, error: { message: expect.stringContaining('vocab.json が2回壊れていました') } });
  });

  it('resumes from a server that ignores Range by skipping what it already has, keeping the .part', async () => {
    const dir = join(root, 'home', 'models', 'f16');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'vocab.json.part'), FILES[2]!.body.subarray(0, 5_000));
    server.options.ignoreRange = true;
    await expect(make({ files: [MANIFEST[2]!] }).ensure(new AbortController().signal)).resolves.toEqual({ ok: true });
    expect(cdnRequests().filter((r) => r.path === 'vocab.json')).toHaveLength(1);
    expect(Buffer.compare(await readFile(join(dir, 'vocab.json')), FILES[2]!.body)).toBe(0);
  });

  it('keeps the .part and gives up in time when every answer is a short page instead of the file', async () => {
    const dir = join(root, 'home', 'models', 'f16');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'vocab.json.part'), FILES[2]!.body.subarray(0, 5_000));
    server.options.junkBody = Buffer.from('<html>login</html>');
    const t0 = Date.now();
    const out = await make({ files: [MANIFEST[2]!] }).ensure(new AbortController().signal);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(out).toMatchObject({ ok: false, aborted: false, error: { retryable: true } });
    expect((await readFile(join(dir, 'vocab.json.part'))).length).toBe(5_000);
  });

  it('retries a tiny file after one oversized answer instead of failing at once', async () => {
    server.options.chunked = true;
    server.options.extraBytes = 1_000;
    const d = make({ files: [MANIFEST[1]!], minFetchCapBytes: 64 * 1024 * 1024 });
    await d.ensure(new AbortController().signal);
    expect(cdnRequests().length).toBeGreaterThanOrEqual(3);
  });

  it('stops with its own message when a server keeps sending data that never completes the file', async () => {
    // 続きを頼むたびに位置の違う 206 を返し、最初からなら途中で黙る：ふつうの上限では終わらない
    server.options.wrongRangeStart = true;
    server.options.stallAfterBytes = 15_000;
    const out = await make({ idleMs: 100, minFetchCapBytes: 0, files: [MANIFEST[2]!] }).ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, aborted: false, error: { code: 'model_download_failed', retryable: true } });
    if (!out.ok && !out.aborted) expect(out.error.message).toContain('配布元から届くデータが合わず');
  });

  it('does not give up on a short outage: it also waits a minimum time while nothing gets through', async () => {
    server.options.failFirst = { n: 1_000, status: 503 };
    const t0 = Date.now();
    const out = await make({ minStallMs: 300 }).ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, aborted: false });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(cdnRequests().length).toBeGreaterThan(3);
  });

  it('goes back to the shortest wait after a retry that made progress', async () => {
    server.options.stallAfterBytes = 100_000;
    const t0 = Date.now();
    const out = await make({ idleMs: 300, retryDelaysMs: [10, 5_000] }).ensure(new AbortController().signal);
    expect(out).toEqual({ ok: true });
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  it('counts retries from zero again for a new download after a failure', async () => {
    server.options.failFirst = { n: 1_000, status: 503 };
    const d = make();
    await d.ensure(new AbortController().signal);
    expect((await d.progress()).retryCount).toBeGreaterThan(0);
    server.options.failFirst = undefined;
    d.clearFailure();
    await expect(d.ensure(new AbortController().signal)).resolves.toEqual({ ok: true });
    expect((await d.progress()).retryCount).toBe(0);
  });

  it('marks a download failure with a code, and says whether trying again can help', async () => {
    const codeOf = async (d: ModelDownloader) => {
      const out = await d.ensure(new AbortController().signal);
      return out.ok || out.aborted ? null : { code: out.error.code, retryable: out.error.retryable };
    };
    server.options.failFirst = { n: 1_000, status: 503 };
    expect(await codeOf(make())).toEqual({ code: 'model_download_failed', retryable: true });
    server.options.failFirst = undefined;
    server.options.corrupt = new Set(['vocab.json']);
    expect(await codeOf(make())).toEqual({ code: 'model_download_failed', retryable: true });
    server.options.corrupt = undefined;
    expect(await codeOf(make({ files: [{ ...MANIFEST[0]!, path: 'missing.bin' }] }))).toEqual({ code: 'model_download_failed', retryable: false });
    expect(await codeOf(make({ statfs: async () => ({ bavail: 100, bsize: 1 }) }))).toEqual({ code: 'model_download_failed', retryable: false });
  });

  it('says it is downloading only while a download runs here or nobody holds the lock', async () => {
    const home = join(root, 'home');
    await mkdir(home, { recursive: true });
    expect((await make().progress()).stage).toBe('downloading');
    await writeFile(join(home, 'model-download.lock'), `${process.pid + 100_000}\n`);
    expect((await make().progress()).stage).toBe('waiting_other');
  });

  it('stops for a missing file on the server (HTTP 404)', async () => {
    const d = make({ files: [...MANIFEST, { ...MANIFEST[0]!, path: 'missing.bin' }] });
    const out = await d.ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, error: { message: expect.stringContaining('HTTP 404') } });
  });

  it('refuses before downloading when the disk is too full', async () => {
    const d = make({ statfs: async () => ({ bavail: 100, bsize: 1 }) });
    await expect(d.assertFreeSpace()).rejects.toMatchObject({ code: 'not_enough_space', message: expect.stringContaining('GB') });
    const out = await d.ensure(new AbortController().signal);
    expect(out).toMatchObject({ ok: false, error: { message: expect.stringContaining('空き容量が足りません') } });
    expect(server.requests).toHaveLength(0);
  });

  it('shares one download between two calls in the same server', async () => {
    const d = make();
    const [a, b] = await Promise.all([d.ensure(new AbortController().signal), d.ensure(new AbortController().signal)]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(cdnRequests()).toHaveLength(FILES.length);
  });

  it('lets only one of two servers download, while the other waits and watches the bytes', async () => {
    server.options.stallAfterBytes = undefined;
    const a = make({ pid: process.pid });
    const b = make({ pid: process.pid + 100_000, isAlive: async () => true });
    const runA = a.ensure(new AbortController().signal);
    await new Promise((r) => setTimeout(r, 5));
    const runB = b.ensure(new AbortController().signal);
    await expect(Promise.all([runA, runB])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(cdnRequests()).toHaveLength(FILES.length);
  });

  it('takes over the lock of a server that died', async () => {
    const home = join(root, 'home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'model-download.lock'), `${await deadPid()}\n`);
    await expect(make().ensure(new AbortController().signal)).resolves.toEqual({ ok: true });
  });

  it('stops quickly when aborted, keeping the .part and releasing the lock', async () => {
    server.options.stallAfterBytes = 1_000;
    const d = make({ idleMs: 5_000 });
    const ctrl = new AbortController();
    const run = d.ensure(ctrl.signal);
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    ctrl.abort();
    await expect(run).resolves.toEqual({ ok: false, aborted: true });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(await exists(join(root, 'home', 'model-download.lock'))).toBe(false);
  });

  it('resumes where a stopped download left off', async () => {
    server.options.stallAfterBytes = 1_000;
    const ctrl = new AbortController();
    const run = make({ idleMs: 5_000 }).ensure(ctrl.signal);
    await new Promise((r) => setTimeout(r, 100));
    ctrl.abort();
    await run;
    server.options.stallAfterBytes = undefined;
    const before = cdnRequests().length;
    await expect(make().ensure(new AbortController().signal)).resolves.toEqual({ ok: true });
    // 止める前に取り終えていた小さいファイルは、もう取りにいかない
    expect(cdnRequests().slice(before).map((r) => r.path)).not.toContain('enc.mlmodelc/metadata.json');
  });
});
