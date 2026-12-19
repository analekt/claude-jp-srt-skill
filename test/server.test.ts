import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Config } from '../src/config.js';
import { JobRunner } from '../src/jobs/runner.js';
import { JobStore } from '../src/jobs/store.js';
import { createServer } from '../src/server.js';
import { TranscribeService } from '../src/service.js';
import { SubtitleService } from '../src/subtitleService.js';
import { FAKE_CLI, FIXTURES, makeModelDir, makeTmpDir, removeDir } from './helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';

let root: string;
let allowed: string;
let runner: JobRunner;
let client: Client;

beforeEach(async () => {
  root = await makeTmpDir();
  allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
  await copyFile(join(FIXTURES, 'audio.wav'), join(allowed, 'talk.wav'));
  await copyFile(join(FIXTURES, 'portrait.mp4'), join(allowed, 'short.mp4'));
  await copyFile(join(FIXTURES, 'stereo_two_speakers.mp3'), join(allowed, 'pair.mp3'));
  const config: Config = Object.freeze({
    allowedDirs: [allowed], homeDir: join(root, 'home'), cliPath: FAKE_CLI,
    modelDir: await makeModelDir(root), ffmpegPath: FFMPEG, ffprobePath: FFPROBE, binDirs: [],
  });
  const store = new JobStore(join(config.homeDir, 'jobs'));
  runner = new JobRunner({ store, config, pid: process.pid, lockFile: join(config.homeDir, 'transcribe.lock'), lockRetryMs: 30 });
  const service = new TranscribeService({ config, store, runner, pid: process.pid });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const subtitles = new SubtitleService({ config, store });
  await createServer(service, subtitles).connect(serverSide);
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
});

afterEach(async () => {
  await client.close();
  await runner.shutdown();
  await removeDir(root);
});

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> };
const call = async (name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;
const textOf = (r: ToolResult) => r.content.find((c) => c.type === 'text')?.text ?? '';

describe('cohere-srt MCP server', () => {
  it('lists the four tools with their inputs', async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(['build_srt', 'get_text', 'transcribe_start', 'transcribe_status']);
    expect(byName.get_text?.inputSchema.required).toEqual(['job_id']);
    expect(byName.build_srt?.inputSchema.required).toEqual(['job_id', 'lines', 'chars_per_line']);
    expect(byName.transcribe_start?.inputSchema.required).toEqual(['path']);
    expect(byName.transcribe_status?.inputSchema.required).toEqual(['job_id']);
    expect(byName.transcribe_status?.description).toContain('50');
  });

  it('starts a job and waits for it with transcribe_status', async () => {
    const started = await call('transcribe_start', { path: join(allowed, 'talk.wav') });
    expect(started.isError).toBeFalsy();
    const jobId = started.structuredContent?.job_id as string;
    expect(jobId).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(textOf(started))).toMatchObject({ job_id: jobId });

    const status = await call('transcribe_status', { job_id: jobId, wait_seconds: 10 });
    expect(status.isError).toBeFalsy();
    expect(status.structuredContent).toMatchObject({ job_id: jobId, state: 'done', progress_percent: 100 });
  });

  it('returns errors as tool errors that carry the error code', async () => {
    const vertical = await call('transcribe_start', { path: join(allowed, 'short.mp4') });
    expect(vertical.isError).toBe(true);
    expect(vertical.structuredContent).toMatchObject({ error: 'vertical_video' });
    expect(textOf(vertical)).toContain('縦動画');

    const outside = await call('transcribe_start', { path: '/etc/hosts' });
    expect(outside.structuredContent).toMatchObject({ error: 'path_not_allowed' });

    const missing = await call('transcribe_status', { job_id: 'ffffffffffffffff', wait_seconds: 0 });
    expect(missing).toMatchObject({ isError: true, structuredContent: { error: 'job_not_found' } });
  });

  it('reads the numbered text and builds the SRT next to the source file', async () => {
    const started = await call('transcribe_start', { path: join(allowed, 'talk.wav') });
    const jobId = started.structuredContent?.job_id as string;
    await call('transcribe_status', { job_id: jobId, wait_seconds: 10 });

    const page = await call('get_text', { job_id: jobId });
    expect(page.isError).toBeFalsy();
    // 本文は content だけで返す（structuredContent があると、Claude Code はそちらしか見せない）
    expect(page.structuredContent).toBeUndefined();
    const lines = textOf(page).split('\n');
    expect(lines[0]).toContain('全2文');
    expect(lines[0]).toContain('next_offset=null');
    expect(lines[1]).toMatch(/^1\t0:00:00\.0\t[0-9:.]+\t本日はお時間をいただきありがとうございます。$/);

    const first = await call('get_text', { job_id: jobId, limit: 1 });
    expect(first.structuredContent).toBeUndefined();
    expect(textOf(first).split('\n')[0]).toContain('next_offset=1');

    const beyond = await call('get_text', { job_id: jobId, offset: 10 });
    expect(beyond.isError).toBeFalsy();
    expect(beyond.structuredContent).toBeUndefined();
    expect(textOf(beyond)).toBe('文はありません（全2文。offset=10 は文の数を超えています）。next_offset=null\n');

    const built = await call('build_srt', {
      job_id: jobId, lines: 2, chars_per_line: 20,
      corrections: [{ id: 2, before: '伺います', after: 'うかがいます', note: null }],
    });
    expect(built.isError).toBeFalsy();
    expect(built.structuredContent).toMatchObject({
      srt_path: join(await realpath(allowed), 'talk.srt'), corrections: { applied: 1, rejected: [], review: 0 },
    });
    const srt = await readFile(join(allowed, 'talk.srt'), 'utf8');
    expect(srt).toContain('うかがいます');
    // 既定では句読点を半角スペースにし、行頭・行末では消す
    expect(srt).not.toMatch(/[、。]/);
    expect(built.structuredContent).toMatchObject({ settings: { punctuation: 'space' } });

    const kept = await call('build_srt', { job_id: jobId, lines: 2, chars_per_line: 20, punctuation: 'keep' });
    expect(kept.isError).toBeFalsy();
    expect(await readFile(join(allowed, 'talk.srt'), 'utf8')).toContain('。');

    const bad = await call('build_srt', { job_id: jobId, lines: 2, chars_per_line: 20, punctuation: 'drop' });
    expect(bad.isError).toBe(true);
  });

  it('rejects build settings outside the design before running anything', async () => {
    const bad = await call('build_srt', { job_id: 'ffffffffffffffff', lines: 3, chars_per_line: 20 });
    expect(bad.isError).toBe(true);
    const missing = await call('build_srt', { job_id: 'ffffffffffffffff', lines: 1, chars_per_line: 20 });
    expect(missing).toMatchObject({ isError: true, structuredContent: { error: 'job_not_found' } });
  });

  it('rejects arguments of the wrong type before running anything', async () => {
    const bad = await call('transcribe_start', { path: 42 });
    expect(bad.isError).toBe(true);
    const unknownSplit = await call('transcribe_start', { path: join(allowed, 'pair.mp3'), split: 'both' });
    expect(unknownSplit.isError).toBe(true);
  });
});

describe('transcribe_start の split（左右の話者ごとに分けるか）', () => {
  it('none と left_right を受け取り、省いてもよい（既定値は無い）', async () => {
    const { tools } = await client.listTools();
    const start = tools.find((t) => t.name === 'transcribe_start');
    expect(start?.inputSchema.required).toEqual(['path']);
    expect(start?.inputSchema.properties?.split).toMatchObject({ enum: ['none', 'left_right'] });
    expect(start?.inputSchema.properties?.split).not.toHaveProperty('default');
    expect(start?.description).toContain('needs_split_choice');
  });

  it('省くと、左右に1人ずつの2人の収録なら受け付けずに聞く（job_id は返さない）', async () => {
    const res = await call('transcribe_start', { path: join(allowed, 'pair.mp3') });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ state: 'needs_split_choice', stereo: { verdict: 'two_speakers' } });
    expect(res.structuredContent).not.toHaveProperty('job_id');
  });

  it('left_right で分けられない音声なら、種類つきのエラーで返る', async () => {
    const mono = await call('transcribe_start', { path: join(allowed, 'talk.wav'), split: 'left_right' });
    expect(mono).toMatchObject({ isError: true, structuredContent: { error: 'not_stereo' } });
  });

  it('left_right なら左右を別々に文字起こしする', async () => {
    const started = await call('transcribe_start', { path: join(allowed, 'pair.mp3'), split: 'left_right' });
    expect(started.structuredContent).toMatchObject({ split: 'left_right', stereo: { verdict: 'two_speakers' } });
    const status = await call('transcribe_status', { job_id: started.structuredContent?.job_id, wait_seconds: 10 });
    expect(status.structuredContent).toMatchObject({ state: 'done', split: 'left_right' });
  });

  it('left_right のジョブは、話者と注の列つきで読み、話者ごとの SRT を書く', async () => {
    const started = await call('transcribe_start', { path: join(allowed, 'pair.mp3'), split: 'left_right' });
    const jobId = started.structuredContent?.job_id as string;
    await call('transcribe_status', { job_id: jobId, wait_seconds: 10 });

    const page = await call('get_text', { job_id: jobId });
    expect(page.isError).toBeFalsy();
    expect(page.structuredContent).toBeUndefined();
    const [head, ...rows] = textOf(page).split('\n').filter(Boolean);
    expect(head).toContain('番号<TAB>話者<TAB>開始<TAB>終了<TAB>本文<TAB>注');
    expect(head).toContain('next_offset=null');
    expect(head).toContain('表に出していません');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).toMatch(/^\d+\t[LR]\t[0-9:.]+\t[0-9:.]+\t[^\t]+\t[^\t]*$/);

    const built = await call('build_srt', {
      job_id: jobId, lines: 2, chars_per_line: 20, backchannels: 'drop', speaker_overrides: [{ id: 1, speaker: 'L' }], drop: [999],
    });
    expect(built.isError).toBeFalsy();
    expect(built.structuredContent).toMatchObject({ split: 'left_right', edits: { rejected: [{ id: 999, field: 'drop' }] } });
    const speakers = built.structuredContent?.speakers as Record<string, { srt_path: string }>;
    expect(Object.keys(speakers).length).toBeGreaterThan(0);
    for (const [side, v] of Object.entries(speakers)) expect(v.srt_path).toBe(join(await realpath(allowed), `pair_${side}.srt`));

    const wrong = await call('build_srt', { job_id: jobId, lines: 2, chars_per_line: 20, speaker_overrides: [{ id: 1, speaker: 'C' }] });
    expect(wrong.isError).toBe(true);
  });
});
