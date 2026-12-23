#!/usr/bin/env node
// 話者分け（左右に1人ずつ2人の収録を、話者ごとに2つのSRTにする）を、ビルドした cohere-srt と本物のモデルで通す。
//   node scripts/e2e-split.mjs [2人の収録] [待つ秒数]
//   （既定は test/fixtures/media/stereo_two_speakers.mp3 と 50。素材は scripts/make-stereo-fixtures.sh で作る）
// 確かめること：分けられないファイルを断る、split を省くと始めずに聞く、left_right で左右を文字起こしして
// 6列の get_text と話者ごとの SRT を返す、結果を使い回す、省いて呼び直すとまた聞く。
// 入力は一時フォルダに写してから渡す（SRT が元の場所に書かれないように）。作業フォルダも一時フォルダに作る。
// E2E_BUNDLE に展開した拡張（.mcpb）のフォルダを渡すと、拡張と同じ起動のしかたで試す。
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { managedModelDir } from '../dist/config.js';

const DEV_MODEL = process.env.E2E_DOWNLOAD === '1' ? {} : {
  COHERE_SRT_MODEL_DIR: process.env.COHERE_SRT_MODEL_DIR ?? managedModelDir(join(homedir(), 'Library', 'Application Support', 'cohere-srt')),
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA = join(ROOT, 'test', 'fixtures', 'media');
const SOURCE = process.argv[2] ?? join(MEDIA, 'stereo_two_speakers.mp3');
const WAIT_SEC = Number(process.argv[3] ?? 50);
const CALL_BUDGET_MS = 50_000;
/** 1回の待ちが50秒なので、200回で約2時間45分（55分の収録の話者分けは15分ほど） */
const MAX_STATUS_CALLS = 200;

const work = await mkdtemp(join(tmpdir(), 'cohere-srt-e2e-split-'));
const allowed = join(work, 'allowed');
await mkdir(allowed, { recursive: true });
const input = join(allowed, basename(SOURCE));
await copyFile(SOURCE, input);
const mono = join(allowed, 'mono.wav');
await copyFile(join(MEDIA, 'audio.wav'), mono);
const dualMono = join(allowed, 'dual_mono.mp3');
await copyFile(join(MEDIA, 'stereo_dual_mono.mp3'), dualMono);
const serverLog = createWriteStream(join(work, 'server.log'));

const BUNDLE = process.env.E2E_BUNDLE;
const bundleEnv = BUNDLE
  ? { COHERE_SRT_ALLOW_ALL: 'false', COHERE_SRT_LAUNCHER: 'mcpb', COHERE_SRT_CLI: join(BUNDLE, 'bin', 'fluidaudiocli') }
  : {};
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(BUNDLE ?? ROOT, 'dist', 'index.js'), allowed],
  env: { HOME: homedir(), PATH: '/usr/bin:/bin', COHERE_SRT_HOME: join(work, 'home'), ...DEV_MODEL, ...bundleEnv },
  stderr: 'pipe',
});
transport.stderr?.pipe(serverLog);
const client = new Client({ name: 'cohere-srt-e2e-split', version: '0.0.0' });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'OK  ' : 'NG  '} ${name}${detail ? `  ${detail}` : ''}`);
};

async function call(name, args) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const ms = Date.now() - t0;
  if (ms > CALL_BUDGET_MS) check(`${name} が50秒以内に返る`, false, `${ms}ms`);
  return { res, ms, body: res.structuredContent ?? {}, text: res.content?.[0]?.text ?? '' };
}

/** get_text の1行目（見出し）から、全体の文の数と next_offset を読む */
function pageHeader(text) {
  const head = text.split('\n')[0] ?? '';
  const total = Number(head.match(/全(\d+)文/)?.[1] ?? 0);
  const next = head.match(/next_offset=(\d+|null)/)?.[1];
  return { head, total, next: next === undefined || next === 'null' ? null : Number(next) };
}

async function waitDone(jobId) {
  const t0 = Date.now();
  let status;
  for (let i = 0; i < MAX_STATUS_CALLS; i += 1) {
    status = await call('transcribe_status', { job_id: jobId, wait_seconds: WAIT_SEC });
    const b = status.body;
    console.log(`     status: ${b.state}/${b.phase ?? '-'} ${b.progress_percent ?? '-'}% 残り${b.remaining_sec ?? '-'}秒  ${b.message}`);
    if (b.state === 'done' || b.state === 'failed') break;
  }
  return { status, sec: (Date.now() - t0) / 1000 };
}

/** 全文を読む。エラーなら最初のエラーの返事を返す */
async function readAll(jobId) {
  const pages = [];
  for (let offset = 0; offset !== null && pages.length < 50;) {
    const page = await call('get_text', { job_id: jobId, offset });
    pages.push(page);
    if (page.res.isError) return { pages, error: page };
    offset = pageHeader(page.text).next;
  }
  const rows = pages.flatMap((p) => p.text.split('\n').slice(1).filter(Boolean));
  return { pages, rows, header: pageHeader(pages[0]?.text ?? ''), error: null };
}

async function refusals() {
  const m = await call('transcribe_start', { path: mono, split: 'left_right' });
  check('モノラルを left_right で渡すと not_stereo で断る', m.res.isError === true && m.body.error === 'not_stereo', m.body.message ?? '');
  const d = await call('transcribe_start', { path: dualMono, split: 'left_right' });
  check('左右が同じ音を left_right で渡すと not_two_speakers で断る', d.res.isError === true && d.body.error === 'not_two_speakers', d.body.message ?? '');
}

async function proposal(label) {
  const p = await call('transcribe_start', { path: input });
  check(`${label}：split を省くと、始めずに needs_split_choice で返す`,
    !p.res.isError && p.body.state === 'needs_split_choice' && p.body.job_id === undefined && p.ms < 10_000,
    `${p.ms}ms ${JSON.stringify(p.body.stereo ?? p.body)}`);
  return p;
}

async function speakerSrts(jobId) {
  const built = await call('build_srt', { job_id: jobId, lines: 2, chars_per_line: 20, backchannels: 'keep' });
  const b = built.body;
  const written = ['L', 'R'].filter((s) => b.speakers?.[s]);
  const filesOk = written.every((s) => existsSync(b.speakers[s].srt_path) && existsSync(b.speakers[s].report_path)
    && basename(b.speakers[s].srt_path).endsWith(`_${s}.srt`));
  check('build_srt が話者ごとの SRT と修正一覧（_L・_R）を書く', !built.res.isError && written.length === 2 && (b.skipped_speakers ?? []).length === 0 && filesOk,
    `${built.ms}ms ${written.map((s) => `${s}:${b.speakers[s].cue_count}枚`).join(' ')} skipped=${JSON.stringify(b.skipped_speakers ?? [])}`);
  for (const s of written) {
    const srt = await readFile(b.speakers[s].srt_path, 'utf8');
    console.log(`     ${s} の先頭: ${srt.split('\n').slice(0, 4).join(' / ')}`);
  }
  if (built.res.isError) console.log(`     build_srt のエラー: ${built.text}`);
}

try {
  await client.connect(transport);
  await refusals();
  await proposal('1回目');

  const started = await call('transcribe_start', { path: input, split: 'left_right' });
  check('left_right で受け付ける', !started.res.isError && typeof started.body.job_id === 'string',
    `${started.ms}ms stereo=${JSON.stringify(started.body.stereo)}`);
  const jobId = started.body.job_id;
  const { status, sec } = await waitDone(jobId);
  check('左右の文字起こしが完了する', status.body.state === 'done', `${sec.toFixed(1)}秒 ${status.body.error?.message ?? ''}`);

  const jobDir = join(work, 'home', 'jobs', jobId);
  check('ジョブに左右の生の文字起こし・音量・speakers.json が残る',
    ['cohere_raw.L.txt', 'cohere_raw.R.txt', 'levels.f64', 'speakers.json'].every((f) => existsSync(join(jobDir, f))));

  const text = await readAll(jobId);
  if (text.error) {
    check('get_text で話者ごとの全文を読める', false, `${text.error.body.error ?? ''}: ${text.error.text}`);
  } else {
    const sixColumns = text.rows.every((r) => r.split('\t').length === 6 && /^\d+\t[LR]\t/.test(r));
    const bothSpeakers = ['L', 'R'].every((s) => text.rows.some((r) => r.split('\t')[1] === s));
    check('get_text が6列（番号・話者・開始・終了・本文・注）で全文を返す',
      text.rows.length === text.header.total && text.header.total > 0 && sixColumns && bothSpeakers,
      `${text.header.total}文 L=${text.rows.filter((r) => r.split('\t')[1] === 'L').length} R=${text.rows.filter((r) => r.split('\t')[1] === 'R').length}`);
    console.log(`     見出し: ${text.header.head}`);
    text.rows.slice(0, 6).forEach((r) => console.log(`     ${r}`));
    await speakerSrts(jobId);
  }

  const again = await call('transcribe_start', { path: input, split: 'left_right' });
  check('同じファイルを left_right で呼び直すと結果を使い回す',
    again.body.reused === true && again.body.state === 'done' && again.body.job_id === jobId);
  await proposal('使い回しのあと');
} catch (e) {
  check('例外なく終わる', false, String(e?.stack ?? e));
} finally {
  await client.close().catch(() => undefined);
  serverLog.end();
}

const failed = results.filter((r) => !r.ok).length;
await writeFile(join(work, 'result.json'), JSON.stringify({ source: SOURCE, results }, null, 1));
console.log(`\n${results.length - failed}/${results.length} 合格。作業フォルダ: ${work}（サーバーのログは server.log）`);
process.exit(failed === 0 ? 0 : 1);
