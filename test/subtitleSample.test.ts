/**
 * 手元の長い収録（55分）で、build_srt の中身が試作と同じ SRT と修正一覧を書くかを確かめる。
 * 基準（test/fixtures/golden/sample/）は公開しないので、基準のない環境では飛ばす。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobStore } from '../src/jobs/store.js';
import { applyPunctuation } from '../src/srt/punctuation.js';
import { readSrt } from '../src/srt/srtFile.js';
import { SubtitleService } from '../src/subtitleService.js';
import { HAS_SAMPLE, sampleJson, sampleText } from './srt/golden.js';
import { makeTmpDir, removeDir, seedDoneJob } from './helpers.js';
import { monoView } from './splitJob.js';

const JOB = '0123456789abcdef';

describe.skipIf(!HAS_SAMPLE)('55分の収録で、build_srt が試作と同じものを書く', () => {
  let root: string;
  let allowed: string;
  let stem: string;
  let service: SubtitleService;

  beforeAll(async () => {
    root = await realpath(await makeTmpDir());
    allowed = join(root, 'media');
    await mkdir(allowed);
    // 元のファイルの名前（修正一覧の見出しになる）は、基準の修正一覧から取る
    stem = /^# 修正一覧（(.+)）$/m.exec(sampleText('修正一覧.md'))![1]!;
    const source = join(allowed, `${stem}.m4a`);
    await writeFile(source, 'audio');
    const store = new JobStore(join(root, 'jobs'));
    await seedDoneJob(store, { jobId: JOB, sourcePath: source, raw: sampleText('cohere_raw.txt') });
    service = new SubtitleService({ config: { allowedDirs: [allowed] }, store });
  });

  afterAll(async () => {
    await removeDir(root);
  });

  it('get_text の表を全ページつなぐと、試作の text と同じ', async () => {
    const pages: string[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page = await service.getText(JOB, offset);
      pages.push(page.text);
      offset = page.next_offset;
    }
    expect(pages).toHaveLength(4);
    expect(pages.join('')).toBe(sampleText('text.tsv'));
  });

  // 試作には句読点の置き換えが無いので、基準と比べるときは句読点を残す（keep）
  it('修正なしの2行20字（句読点を残す）は w20l2.srt と同じ', async () => {
    const res = monoView(await service.buildSrt({
      jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [], punctuation: 'keep',
    }));
    expect(await readFile(res.srt_path, 'utf8')).toBe(sampleText('w20l2.srt'));
    expect(res.check.summary).toBe(sampleText('w20l2.check.txt').split('\n')[0]);
  });

  it('既定では、w20l2.srt と同じ時刻のまま、句読点だけを半角スペースにする', async () => {
    const res = monoView(await service.buildSrt({ jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [] }));
    const srt = await readFile(res.srt_path, 'utf8');
    expect(srt).not.toMatch(/[、。]/);
    expect(readSrt(srt)).toEqual(applyPunctuation(readSrt(sampleText('w20l2.srt')), 'space'));
    expect(res.settings.punctuation).toBe('space');
  });

  it('修正あり（句読点を残す）は w20l2_fixed.srt と修正一覧.md と同じ', async () => {
    const corr = sampleJson<{ corrections: never[]; review: never[] }>('corrections.json');
    const res = monoView(await service.buildSrt({
      jobId: JOB, lines: 2, charsPerLine: 20, corrections: corr.corrections, review: corr.review, punctuation: 'keep',
    }));
    expect(await readFile(res.srt_path, 'utf8')).toBe(sampleText('w20l2_fixed.srt'));
    expect(await readFile(res.report_path, 'utf8')).toBe(sampleText('修正一覧.md'));
    expect(res.report_path).toBe(join(allowed, `${stem}_修正一覧.md`));
  });
});
