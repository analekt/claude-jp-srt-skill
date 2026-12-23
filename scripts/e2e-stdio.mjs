#!/usr/bin/env node
// ビルドした cohere-srt を本物の MCP クライアントから stdio で起動し、本物のモデルで文字起こしから SRT の書き出しまで通す。
// 文字起こしの結果が手元の基準（test/fixtures/golden/sample/cohere_raw.txt）と同じなら、SRT も基準と比べる。
//   node scripts/e2e-stdio.mjs [音声ファイル] [待つ秒数]   （既定は ~/asr-bench/smoke/ja.wav と 50）
// 作業フォルダは一時フォルダに作る（~/Library/Application Support は使わない）。
// PATH は Claude Desktop と同じように短くして、ffmpeg を自分で見つけられるかも確かめる。
// E2E_BUNDLE に展開した拡張（.mcpb）のフォルダを渡すと、拡張と同じ起動のしかた（同梱の fluidaudiocli など）で試す。
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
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
const SOURCE = process.argv[2] ?? join(homedir(), 'asr-bench', 'smoke', 'ja.wav');
const WAIT_SEC = Number(process.argv[3] ?? 50);
const CALL_BUDGET_MS = 50_000;

const work = await mkdtemp(join(tmpdir(), 'cohere-srt-e2e-'));
const allowed = join(work, 'allowed');
await mkdir(allowed, { recursive: true });
const input = join(allowed, basename(SOURCE));
await copyFile(SOURCE, input);
await copyFile(join(ROOT, 'test', 'fixtures', 'media', 'portrait.mp4'), join(allowed, 'portrait.mp4'));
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
const client = new Client({ name: 'cohere-srt-e2e', version: '0.0.0' });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'OK  ' : 'NG  '} ${name}${detail ? `  ${detail}` : ''}`);
};

// get_text の1行目（見出し）から、全体の文の数と next_offset を読む
function pageHeader(res) {
  const head = res.content?.[0]?.text?.split('\n')[0] ?? '';
  const total = Number(head.match(/全(\d+)文/)?.[1] ?? 0);
  const next = head.match(/next_offset=(\d+|null)/)?.[1];
  return { total, next: next === undefined || next === 'null' ? null : Number(next) };
}

async function call(name, args) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const ms = Date.now() - t0;
  if (ms > CALL_BUDGET_MS) check(`${name} が50秒以内に返る`, false, `${ms}ms`);
  return { res, ms, body: res.structuredContent ?? {} };
}

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  check('ツールが4つ見える', tools.map((t) => t.name).sort().join(',') === 'build_srt,get_text,transcribe_start,transcribe_status');

  const vertical = await call('transcribe_start', { path: join(allowed, 'portrait.mp4') });
  check('縦動画は vertical_video で止まる', vertical.res.isError === true && vertical.body.error === 'vertical_video');

  const started = await call('transcribe_start', { path: input });
  // 左右に1人ずつ2人の収録を渡すと、始めずに分けるかを聞く返事になる。話者分けは scripts/e2e-split.mjs で試す
  if (started.body.state === 'needs_split_choice') {
    throw new Error('2人の収録（左右に1人ずつ）なので文字起こしが始まりませんでした。この試験には1人の音声を渡し、話者分けは npm run e2e:split で試してください');
  }
  check('transcribe_start がすぐ返る', !started.res.isError && started.ms < 10_000, `${started.ms}ms ${JSON.stringify(started.body.media)}`);
  const jobId = started.body.job_id;

  const t0 = Date.now();
  let status;
  for (let i = 0; i < 40; i += 1) {
    status = await call('transcribe_status', { job_id: jobId, wait_seconds: WAIT_SEC });
    const b = status.body;
    console.log(`     status: ${b.state}/${b.phase ?? '-'} ${b.progress_percent ?? '-'}% 残り${b.remaining_sec ?? '-'}秒 呼び出し${status.ms}ms  ${b.message}`);
    if (b.state === 'done' || b.state === 'failed') break;
  }
  check('文字起こしが完了する', status.body.state === 'done', `${((Date.now() - t0) / 1000).toFixed(1)}秒`);

  const raw = await readFile(join(work, 'home', 'jobs', jobId, 'cohere_raw.txt'), 'utf8');
  const lines = raw.split('\n');
  const wordLines = lines.filter((l) => /^\s*\[\s*[\d.]+\s*-\s*[\d.]+\s*\]/.test(l)).length;
  check('cohere_raw.txt に本文と単語の時刻がある', wordLines > 0 && lines[0].trim().length > 0, `単語の行 ${wordLines}`);
  console.log(`     本文の先頭: ${lines[0].slice(0, 60)}`);

  const golden = join(ROOT, 'test', 'fixtures', 'golden', 'sample');
  const sameAsGolden = existsSync(join(golden, 'cohere_raw.txt')) && raw === await readFile(join(golden, 'cohere_raw.txt'), 'utf8');

  const pages = [];
  let page;
  for (let offset = 0; offset !== null && pages.length < 50; offset = pageHeader(page.res).next) {
    page = await call('get_text', { job_id: jobId, offset });
    pages.push(page);
  }
  const total = pages[0] ? pageHeader(pages[0].res).total : 0;
  const rows = pages.flatMap((p) => p.res.content[0].text.split('\n').slice(1).filter(Boolean));
  const failedPage = pages.find((p) => p.res.isError);
  check('get_text で全文を読める', !failedPage && rows.length === total && total > 0,
    failedPage
      ? `エラー: ${failedPage.res.content?.[0]?.text ?? ''}`
      : `${pages.length}ページ・${total}文・最長の呼び出し${Math.max(...pages.map((p) => p.ms))}ms`);
  check('get_text は本文だけを返す（structuredContent が無い）', pages.every((p) => p.res.structuredContent === undefined));
  console.log(`     1行目: ${rows[0]?.slice(0, 60)}`);

  const built = await call('build_srt', { job_id: jobId, lines: 2, chars_per_line: 20 });
  const b = built.body;
  check('build_srt が SRT と修正一覧を元のファイルの隣に書く', !built.res.isError && existsSync(b.srt_path ?? '') && existsSync(b.report_path ?? ''),
    `${built.ms}ms 字幕${b.cue_count}枚 ${b.check?.summary ?? JSON.stringify(b)}`);
  const defaultSrt = existsSync(b.srt_path ?? '') ? await readFile(b.srt_path, 'utf8') : '';
  check('既定では SRT に「、」「。」が無い（半角スペースにし、行頭・行末では消す）',
    b.settings?.punctuation === 'space' && defaultSrt !== '' && !/[、。]/.test(defaultSrt) && !/^ | $/m.test(defaultSrt));
  if (sameAsGolden) {
    // 試作には句読点の置き換えが無いので、基準と比べるときは句読点を残して組み直す
    const kept = await call('build_srt', { job_id: jobId, lines: 2, chars_per_line: 20, punctuation: 'keep' });
    const srt = await readFile(kept.body.srt_path, 'utf8');
    check('文字起こしが基準と同じなので、句読点を残した SRT は基準（試作の出力）と同じ', srt === await readFile(join(golden, 'w20l2.srt'), 'utf8'));
  } else {
    console.log('     （文字起こしが手元の基準と違うので、SRT の基準との比較は飛ばします）');
  }

  const again = await call('transcribe_start', { path: input });
  check('同じファイルは結果を使い回す', again.body.reused === true && again.body.state === 'done' && again.body.job_id === jobId);

  const missing = await call('transcribe_status', { job_id: '0000000000000000', wait_seconds: 0 });
  check('知らない受付番号は job_not_found', missing.body.error === 'job_not_found');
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
