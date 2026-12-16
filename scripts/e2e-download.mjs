#!/usr/bin/env node
// 初回のモデルのダウンロードを、本物のサーバー（dist）と手元の配り元で通す。
//   node scripts/e2e-download.mjs [f16 のフォルダ]   （既定は、このサーバーが初回に落とした ~/Library/Application Support/cohere-srt のもの）
// 1. 配り元は Hugging Face のまね（元のポートから別のポートへ 302、Range に 206）。速さを抑えて、途中で止められるようにする
// 2. サーバーA で受け付け → ダウンロードの途中で SIGKILL（強制終了）
// 3. サーバーB を起動し、同じファイルを受け付け直す → 続きから取り、文字起こしまで終わる
// どの呼び出しも50秒以内に返ること、B の最初の要求が続きから（Range）であることを確かめる。4.3GB を一時フォルダに書く。
import { createReadStream, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { MODEL_REPO, MODEL_REVISION } from '../dist/modelManifest.js';
import { managedModelDir } from '../dist/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = process.argv[2] ?? managedModelDir(join(homedir(), 'Library', 'Application Support', 'cohere-srt'));
const SOURCE = join(homedir(), 'asr-bench', 'smoke', 'ja.wav');
const BYTES_PER_SEC = 400 * 1024 * 1024;
const CALL_BUDGET_MS = 50_000;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'OK  ' : 'NG  '} ${name}${detail ? `  ${detail}` : ''}`);
};

// ---- 配り元 ----
const requests = [];
function throttle() {
  let start = Date.now();
  let sent = 0;
  return new Transform({
    transform(chunk, _e, done) {
      sent += chunk.length;
      const wait = sent / BYTES_PER_SEC * 1000 - (Date.now() - start);
      setTimeout(() => done(null, chunk), Math.max(0, wait));
    },
  });
}
const sockets = new Set();
const track = (srv) => srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
const cdn = createServer((req, res) => {
  const rel = decodeURIComponent(req.url.replace(/^\/cdn\//, ''));
  requests.push({ path: rel, range: req.headers.range ?? null, at: Date.now() });
  const file = join(MODEL, rel);
  let size;
  try { size = statSync(file).size; } catch { return void res.writeHead(404).end(); }
  const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  const start = m ? Number(m[1]) : 0;
  if (start >= size && start > 0) return void res.writeHead(416).end();
  const headers = { 'content-length': size - start };
  if (start > 0) headers['content-range'] = `bytes ${start}-${size - 1}/${size}`;
  res.writeHead(start > 0 ? 206 : 200, headers);
  createReadStream(file, { start }).pipe(throttle()).pipe(res);
});
track(cdn);
await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
const prefix = `/${MODEL_REPO}/resolve/${MODEL_REVISION}/f16/`;
const origin = createServer((req, res) => {
  if (!req.url.startsWith(prefix)) return void res.writeHead(404).end();
  res.writeHead(302, { location: `http://127.0.0.1:${cdn.address().port}/cdn/${req.url.slice(prefix.length)}` }).end();
});
track(origin);
await new Promise((r) => origin.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${origin.address().port}`;

// ---- サーバー ----
const work = await mkdtemp(join(tmpdir(), 'cohere-srt-e2e-dl-'));
const home = join(work, 'home');
const allowed = join(work, 'allowed');
await mkdir(allowed, { recursive: true });
const input = join(allowed, basename(SOURCE));
await copyFile(SOURCE, input);

async function connect(name) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'index.js'), allowed],
    env: { HOME: homedir(), PATH: '/usr/bin:/bin', COHERE_SRT_HOME: home, COHERE_SRT_MODEL_BASE_URL: BASE },
    stderr: 'pipe',
  });
  const client = new Client({ name: `e2e-download-${name}`, version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function call(client, name, args) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const ms = Date.now() - t0;
  if (ms > CALL_BUDGET_MS) check(`${name} が50秒以内に返る`, false, `${ms}ms`);
  return { body: res.structuredContent ?? {}, ms, isError: res.isError };
}

let exitCode = 1;
try {
  // A：受け付けて、ダウンロードの途中で強制終了
  const a = await connect('A');
  const startA = await call(a.client, 'transcribe_start', { path: input });
  check('初回は受け付けてすぐ返り、ダウンロードがあると伝える', startA.body.model_download_required === true && startA.ms < 5_000,
    `${startA.ms}ms ${startA.body.message}`);
  const st = await call(a.client, 'transcribe_status', { job_id: startA.body.job_id, wait_seconds: 3 });
  check('status にダウンロードの進み具合が出る', st.body.state === 'queued' && st.body.model_download?.downloaded_bytes > 0,
    `${st.body.model_download?.downloaded_bytes} bytes / ${st.body.message}`);
  const pidA = a.transport.pid;
  process.kill(pidA, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 300));
  const killedAt = Date.now();
  check('A を強制終了した', true, `pid ${pidA}`);

  // B：受け付け直して、続きから終わりまで
  const b = await connect('B');
  const startB = await call(b.client, 'transcribe_start', { path: input });
  check('B は続きからのダウンロードだと伝える', /続き/.test(startB.body.message ?? ''), startB.body.message);
  let last = startB.body;
  let maxMs = 0;
  let sawDownload = false;
  for (let i = 0; i < 40 && !['done', 'failed'].includes(last.state); i++) {
    const r = await call(b.client, 'transcribe_status', { job_id: startB.body.job_id, wait_seconds: 45 });
    maxMs = Math.max(maxMs, r.ms);
    sawDownload ||= r.body.model_download !== null;
    last = r.body;
    console.log(`     status: ${last.state} ${last.model_download ? `${last.model_download.percent}% ${last.model_download.stage}` : ''} ${r.ms}ms`);
  }
  check('B で文字起こしまで終わる', last.state === 'done', last.message);
  check('どの status も50秒以内に返る', maxMs < CALL_BUDGET_MS, `最長 ${maxMs}ms`);
  const resumed = requests.filter((r) => r.at > killedAt);
  check('B は取り終えたファイルを取り直さず、途中のファイルは続きから取る',
    resumed.length > 0 && resumed.some((r) => r.range !== null),
    resumed.slice(0, 3).map((r) => `${r.path} ${r.range ?? '最初から'}`).join(' / '));
  const modelDir = join(home, 'models', 'cohere-transcribe-2.0-coreml', MODEL_REVISION, 'f16');
  const leftovers = (await readdir(modelDir, { recursive: true })).filter((f) => f.endsWith('.part'));
  check('.part が残っていない', leftovers.length === 0, leftovers.join(', '));
  const text = await readFile(join(home, 'jobs', startB.body.job_id, 'cohere_raw.txt'), 'utf8');
  check('文字起こしの結果がある', text.trim().length > 0, text.split('\n')[0]);
  await b.client.close();
  exitCode = results.every(Boolean) ? 0 : 1;
} catch (e) {
  console.error('NG   途中で止まりました', e);
} finally {
  for (const s of sockets) s.destroy();
  cdn.close();
  origin.close();
  console.log(`\n${results.filter(Boolean).length}/${results.length} 合格。`);
  await rm(work, { recursive: true, force: true });
}
process.exit(exitCode);
