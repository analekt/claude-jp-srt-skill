#!/usr/bin/env node
// クライアントが前触れなく消えたとき（Claude Desktop の強制終了など）に、
// サーバーが片付け（子を止める・ジョブを待機に戻す・名簿とロックを消す）を済ませて終わるかの試験。
// モデルは使わず、テスト用の偽の fluidaudiocli で文字起こし中の状態を作る。
//   npm run build && node scripts/e2e-shutdown.mjs
import { spawn } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MODEL_FILES } from '../dist/model.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLI = join(ROOT, 'test', 'fake', 'fake-fluidaudiocli.sh');
const AUDIO = join(ROOT, 'test', 'fixtures', 'media', 'audio.wav');

const work = await mkdtemp(join(tmpdir(), 'cohere-srt-shutdown-'));
const allowed = join(work, 'allowed');
const home = join(work, 'home');
const model = join(work, 'model');
const pidFile = join(work, 'cli.pid');
await mkdir(allowed, { recursive: true });
await mkdir(model, { recursive: true });
for (const name of MODEL_FILES) {
  if (name.endsWith('.mlmodelc')) await mkdir(join(model, name), { recursive: true });
  else await writeFile(join(model, name), '{}');
}
await copyFile(AUDIO, join(allowed, 'talk.wav'));

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => access(p).then(() => true, () => false);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'OK  ' : 'NG  '} ${name}${detail ? `  ${detail}` : ''}`);
};

const server = spawn(process.execPath, [join(ROOT, 'dist', 'index.js'), allowed], {
  env: {
    HOME: process.env.HOME, PATH: '/usr/bin:/bin', COHERE_SRT_HOME: home,
    COHERE_SRT_CLI: FAKE_CLI, COHERE_SRT_MODEL_DIR: model,
    FAKE_CLI_SLEEP: '30', FAKE_CLI_PID_FILE: pidFile,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const exited = new Promise((resolve) => server.once('exit', (code, signal) => resolve({ code, signal })));
let stderrText = '';
server.stderr.on('data', (d) => { stderrText += d; });

const replies = new Map();
createInterface({ input: server.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) replies.get(msg.id)?.(msg);
});
let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    replies.set(id, resolve);
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

try {
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shutdown-test', version: '0' } });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const started = await request('tools/call', { name: 'transcribe_start', arguments: { path: join(allowed, 'talk.wav') } });
  const jobId = started.result?.structuredContent?.job_id;
  check('受け付ける', typeof jobId === 'string', jobId);
  for (let i = 0; i < 100 && !(await exists(pidFile)); i += 1) await pause(50);
  const cliPid = Number((await readFile(pidFile, 'utf8')).trim());
  check('偽の fluidaudiocli が動き出す', alive(cliPid), `pid ${cliPid}`);

  // クライアントが消える：こちら側のパイプをすべて閉じる（このあとのサーバーの書き込みは EPIPE になる）
  server.stdout.destroy();
  server.stderr.destroy();
  server.stdin.destroy();
  const result = await Promise.race([exited, pause(15_000).then(() => null)]);
  check('サーバーが15秒以内に、落ちずに終わる', result !== null && result.code === 0, JSON.stringify(result));
  await pause(300);
  check('fluidaudiocli も止まる', !alive(cliPid));
  const rec = JSON.parse(await readFile(join(home, 'jobs', jobId, 'job.json'), 'utf8'));
  check('ジョブは持ち主なしの待機に戻る', rec.state === 'queued' && rec.ownerPid === null, `${rec.state} owner=${rec.ownerPid}`);
  check('名簿から外れる', !(await exists(join(home, 'servers', `${server.pid}.json`))));
  check('ロックが残らない', !(await exists(join(home, 'transcribe.lock'))));
} catch (e) {
  check('例外なく終わる', false, String(e?.stack ?? e));
} finally {
  if (alive(server.pid)) server.kill('SIGKILL');
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} 合格。作業フォルダ: ${work}`);
if (failed > 0) console.log(`サーバーの stderr（閉じる前まで）:\n${stderrText.slice(-1500)}`);
process.exit(failed === 0 ? 0 : 1);
