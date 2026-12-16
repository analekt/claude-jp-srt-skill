#!/usr/bin/env node
// 文字起こしの途中でサーバーが止まったときの試験（本物のモデルを使う）。
//   node scripts/e2e-restart.mjs 長い音声.wav [1,2,3]   （音声は scripts/make-speech.sh で作れる。2つ目は試す場面で、既定はすべて）
// 1. 通常の終了：クライアントが接続を閉じる → fluidaudiocli も止まり、ジョブは待機に戻る → 次のサーバーが続きをやる
// 2. 強制終了：サーバーを SIGKILL する → 次に起動したサーバーが、残った fluidaudiocli を止めてから続きをやる
// 3. 先に動いていたサーバーが、強制終了したサーバーの残りを止めてから、別のジョブを始める
//    2 と 3 では、fluidaudiocli が同時に2本動いた瞬間がないかを0.1秒ごとに数える
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, access } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { managedModelDir } from '../dist/config.js';

// 開発機のモデル（このサーバーが初回に落とした ~/Library/Application Support/cohere-srt のもの）を使う。E2E_DOWNLOAD=1 なら指定せず、初回のダウンロードから試す
const DEV_MODEL = process.env.E2E_DOWNLOAD === '1' ? {} : {
  COHERE_SRT_MODEL_DIR: process.env.COHERE_SRT_MODEL_DIR ?? managedModelDir(join(homedir(), 'Library', 'Application Support', 'cohere-srt')),
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = process.argv[2];
if (!SOURCE) {
  console.error('使い方: node scripts/e2e-restart.mjs 長い音声.wav [1,2,3]（1分以上。scripts/make-speech.sh で作れる。2つ目は試す場面）');
  process.exit(2);
}
const ONLY = (process.argv[3] ?? '1,2,3').split(',').map((s) => s.trim()).filter(Boolean);
const T0 = Date.now();
const stamp = () => `${((Date.now() - T0) / 1000).toFixed(1)}s`.padStart(7);

const work = await mkdtemp(join(tmpdir(), 'cohere-srt-restart-'));
const allowed = join(work, 'allowed');
const home = join(work, 'home');
await mkdir(allowed, { recursive: true });
const input = join(allowed, basename(SOURCE));
await copyFile(SOURCE, input);

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => access(p).then(() => true, () => false);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'OK  ' : 'NG  '} ${name}${detail ? `  ${detail}` : ''}`);
};

/** この試験の作業フォルダを引数に持つ fluidaudiocli のプロセス番号 */
function cliPids() {
  try {
    const out = execFileSync('pgrep', ['-f', `cohere-transcribe ${home}`], { encoding: 'utf8' });
    return out.split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function connect(tag) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'index.js'), allowed],
    env: { HOME: homedir(), PATH: '/usr/bin:/bin', COHERE_SRT_HOME: home, ...DEV_MODEL },
    stderr: 'pipe',
  });
  transport.stderr?.pipe(createWriteStream(join(work, `server-${tag}.log`)));
  const client = new Client({ name: `restart-${tag}`, version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

const call = async (client, name, args) => (await client.callTool({ name, arguments: args })).structuredContent ?? {};
const readJob = async (jobId) => JSON.parse(await readFile(join(home, 'jobs', jobId, 'job.json'), 'utf8'));

/** 0.1秒ごとに fluidaudiocli の数を数え、いちばん多かった数を返す */
function startSampler() {
  let max = 0;
  let slowest = 0;
  let busy = false;
  // 同期の pgrep は、止められている最中のプロセスで待たされると、MCP の応答を読めなくなるので、非同期で数える
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    const t = Date.now();
    execFile('pgrep', ['-f', `cohere-transcribe ${home}`], { encoding: 'utf8' }, (_err, out) => {
      slowest = Math.max(slowest, Date.now() - t);
      max = Math.max(max, (out ?? '').split('\n').filter(Boolean).length);
      busy = false;
    });
  }, 100);
  return () => {
    clearInterval(timer);
    console.log(`     数えるのにかかった最長の時間: ${slowest}ms`);
    return max;
  };
}

/** 同じ音声の末尾に n バイト足したコピー（中身が違うので別のジョブになる） */
async function variant(n) {
  const path = join(allowed, `v${n}-${basename(SOURCE)}`);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, Buffer.concat([await readFile(input), Buffer.alloc(n)]));
  return path;
}

async function waitDone(client, jobId) {
  let st;
  for (let i = 0; i < 20; i += 1) {
    const t = Date.now();
    st = await call(client, 'transcribe_status', { job_id: jobId, wait_seconds: 50 });
    console.log(`     ${stamp()} status ${jobId}: ${st.state}/${st.phase ?? '-'} ${st.progress_percent ?? '-'}% 呼び出し ${Date.now() - t}ms`);
    if (st.state === 'done' || st.state === 'failed') break;
  }
  return st;
}

async function waitForCli(client, jobId) {
  for (let i = 0; i < 30; i += 1) {
    const st = await call(client, 'transcribe_status', { job_id: jobId, wait_seconds: 1 });
    if (st.phase === 'transcribe' && cliPids().length > 0) return true;
  }
  return false;
}

/** 試験の途中で例外になっても、つないだサーバーを閉じてログを残す */
const clients = [];
async function open(tag) {
  const conn = await connect(tag);
  clients.push(conn.client);
  return conn;
}

async function scenario1() {
  // ---- 1. 通常の終了
  const a = await open('a');
  const { job_id: jobId } = await call(a.client, 'transcribe_start', { path: input });
  check('1. 文字起こしが動き出す', await waitForCli(a.client, jobId), `job ${jobId}`);
  const before = cliPids();
  await a.client.close();
  await pause(1500);
  check('1. 接続を閉じると fluidaudiocli も止まる', cliPids().length === 0, `止める前 ${before.join(',')}`);
  const afterA = await readJob(jobId);
  check('1. ジョブは持ち主なしの待機に戻る', afterA.state === 'queued' && afterA.ownerPid === null, `${afterA.state} owner=${afterA.ownerPid}`);
  check('1. ロックが残らない', !(await exists(join(home, 'transcribe.lock'))));

  const b = await open('b');
  const st = await waitDone(b.client, jobId);
  check('1. 次のサーバーが引き継いで終わらせる', st.state === 'done', `attempt ${st.attempt}`);
  await b.client.close();
}

async function scenario2() {
  // ---- 2. 強制終了（同じ音声を別の中身にするため、末尾に1バイト足したコピーを使う）
  const c = await open('c');
  const { job_id: job2 } = await call(c.client, 'transcribe_start', { path: await variant(1) });
  check('2. 文字起こしが動き出す', await waitForCli(c.client, job2), `job ${job2}`);
  const orphanBefore = cliPids();
  const stopSampler = startSampler();
  process.kill(c.transport.pid, 'SIGKILL');
  await pause(1500);
  const orphans = cliPids();
  console.log(`     SIGKILL のあとに残った fluidaudiocli: ${orphans.length > 0 ? orphans.join(',') : 'なし'}（前 ${orphanBefore.join(',')}）`);

  const d = await open('d');
  const st2 = await waitDone(d.client, job2);
  const most = stopSampler();
  check('2. 次のサーバーが動いても、文字起こしは1本だけ', most <= 1, `同時に動いた fluidaudiocli の最大 ${most}`);
  check('2. 引き継いだジョブが終わる', st2.state === 'done', `attempt ${st2.attempt}`);
  check('2. 残っていた fluidaudiocli は止められた', orphans.every((p) => !cliPids().includes(p)), `残り ${orphans.join(',') || 'なし'}`);
  const raw = await readFile(join(home, 'jobs', job2, 'cohere_raw.txt'), 'utf8');
  const firstWord = raw.split('\n').findIndex((l) => /^\s*\[/.test(l));
  const textLines = raw.split('\n').slice(0, firstWord).filter((l) => l.trim()).length;
  check('2. 結果のファイルが混ざっていない（本文は1行）', textLines === 1, `本文の行 ${textLines}`);
  await d.client.close();
  await pause(500);
}

async function scenario3() {
  // ---- 3. 先に動いていたサーバー E が、強制終了した F の残りを止めてから別の文字起こしを始める
  const e = await open('e');
  const f = await open('f');
  const input4 = await variant(2);
  const input5 = await variant(3);
  const { job_id: job4 } = await call(f.client, 'transcribe_start', { path: input4 });
  check('3. F の文字起こしが動き出す', await waitForCli(f.client, job4), `job ${job4}`);
  const stopSampler = startSampler();
  process.kill(f.transport.pid, 'SIGKILL');
  await pause(500);
  const { job_id: job5 } = await call(e.client, 'transcribe_start', { path: input5 });
  const st5 = await waitDone(e.client, job5);
  check('3. E が受け付けた別のジョブが終わる', st5.state === 'done', `job ${job5} attempt ${st5.attempt}`);
  const st4 = await waitDone(e.client, job4);
  check('3. F が残したジョブも E が引き継いで終わる', st4.state === 'done', `job ${job4} attempt ${st4.attempt}`);
  const most = stopSampler();
  check('3. どの時点でも文字起こしは1本だけ', most <= 1, `同時に動いた fluidaudiocli の最大 ${most}`);
  await e.client.close();
  await pause(500);
}

const scenarios = { 1: scenario1, 2: scenario2, 3: scenario3 };
for (const n of ONLY) {
  try {
    await scenarios[n]();
  } catch (e) {
    check(`${n}. 例外なく終わる`, false, String(e?.stack ?? e));
  }
}
for (const client of clients) await client.close().catch(() => undefined);
await pause(1000);
for (const pid of cliPids()) process.kill(pid, 'SIGTERM');

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 合格。作業フォルダ: ${work}`);
process.exit(failed === 0 ? 0 : 1);
