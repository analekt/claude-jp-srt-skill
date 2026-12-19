import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobStore } from '../src/jobs/store.js';
import { OutputLedger } from '../src/outputs.js';
import { readSrt } from '../src/srt/srtFile.js';
import { SubtitleService } from '../src/subtitleService.js';
import { makeRaw, makeTmpDir, removeDir, seedDoneJob, VIDEO_MEDIA } from './helpers.js';
import { monoView } from './splitJob.js';

const JOB = '0123456789abcdef';
const SENTENCES = ['一つ目の文です。', '二つ目の文です。', '三つ目の文です。', '四つ目の文です。', '五つ目の文です。'];

let root: string;
let allowed: string;
let source: string;
let store: JobStore;
let service: SubtitleService;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
  source = join(allowed, '対談.wav');
  await writeFile(source, 'audio');
  const info = await stat(source);
  store = new JobStore(join(root, 'jobs'));
  await seedDoneJob(store, {
    jobId: JOB, sourcePath: source, raw: makeRaw(SENTENCES), stamp: { size: info.size, mtimeMs: info.mtimeMs },
  });
  service = new SubtitleService({ config: { allowedDirs: [allowed] }, store });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(root);
});

const build = (over: Partial<Parameters<SubtitleService['buildSrt']>[0]> = {}) =>
  service.buildSrt({ jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [], ...over }).then(monoView);

describe('SubtitleService.getText', () => {
  it('番号・開始・終了・本文の表を、offset から limit 文ずつ返す', async () => {
    const page = await service.getText(JOB, 0, 2);
    expect(page).toMatchObject({ job_id: JOB, total_sentences: 5, offset: 0, count: 2, next_offset: 2 });
    expect(page.text.split('\n')).toEqual([
      '1\t0:00:00.5\t0:00:01.9\t一つ目の文です。',
      '2\t0:00:02.9\t0:00:04.3\t二つ目の文です。',
      '',
    ]);
  });

  it('最後のページでは next_offset が null', async () => {
    const page = await service.getText(JOB, 4, 2);
    expect(page).toMatchObject({ offset: 4, count: 1, next_offset: null });
    expect(page.text).toMatch(/^5\t/);
  });

  it('既定では150文ずつ返す', async () => {
    const page = await service.getText(JOB);
    expect(page).toMatchObject({ offset: 0, count: 5, next_offset: null });
  });

  it('文の数を超える offset には、空のページを返す', async () => {
    expect(await service.getText(JOB, 9, 2)).toMatchObject({ count: 0, next_offset: null, text: '' });
  });
});

describe('SubtitleService.buildSrt', () => {
  it('SRT と修正一覧を元のファイルの隣に書き、字幕の枚数と点検の結果を返す', async () => {
    const res = await build();
    expect(res.srt_path).toBe(join(allowed, '対談.srt'));
    expect(res.report_path).toBe(join(allowed, '対談_修正一覧.md'));
    expect(res.replaced_existing).toEqual({ srt: false, report: false });
    const cues = readSrt(await readFile(res.srt_path, 'utf8'));
    expect(res.cue_count).toBe(cues.length);
    // 既定では句読点を半角スペースにし、行末では消す
    expect(cues.map((c) => c.lines.join('')).join('').replaceAll(' ', '')).toBe(SENTENCES.join('').replaceAll('。', ''));
    expect(res.check.summary).toMatch(/^字幕 \d+枚/);
    expect(res.settings).toEqual({ lines: 2, chars_per_line: 20, frame_rate: null, punctuation: 'space' });
    expect(await readFile(res.report_path, 'utf8')).toContain('# 修正一覧（対談）');
  });

  it('修正を当て、当てられなかった修正と要確認の件数を返す', async () => {
    const res = await build({
      corrections: [
        { id: 2, before: '二つ目', after: '2つ目', note: '例' },
        { id: 3, before: 'ない語', after: 'x' },
        { id: 99, before: 'a', after: 'b' },
      ],
      review: [{ id: 4, text: '四つ目', note: '聞き取りが怪しい' }],
    });
    expect(res.corrections.applied).toBe(1);
    expect(res.corrections.review).toBe(1);
    expect(res.corrections.rejected).toEqual([
      { id: 3, before: 'ない語', after: 'x', reason: '修正前の文字列が見つからない' },
      { id: 99, before: 'a', after: 'b', reason: 'その番号の文がない' },
    ]);
    expect(await readFile(res.srt_path, 'utf8')).toContain('2つ目の文です');
    const md = await readFile(res.report_path, 'utf8');
    expect(md).toContain('| 2 | 二つ目 | 2つ目 | 例 |');
    expect(md).toContain('| 4 | 四つ目 | 聞き取りが怪しい |');
  });

  it('呼ぶたびに、元の文字起こしから修正を当て直す（前の結果に重ねない）', async () => {
    await build({ corrections: [{ id: 1, before: '一つ目', after: '最初' }] });
    const res = await build({ corrections: [] });
    expect(await readFile(res.srt_path, 'utf8')).toContain('一つ目の文です');
    expect(res.replaced_existing).toEqual({ srt: true, report: true });
  });

  it('punctuation が keep なら、句読点を残す', async () => {
    const res = await build({ punctuation: 'keep' });
    const cues = readSrt(await readFile(res.srt_path, 'utf8'));
    expect(cues.map((c) => c.lines.join('')).join('')).toBe(SENTENCES.join(''));
    expect(res.settings.punctuation).toBe('keep');
  });

  it('同じ名前の SRT が自分の書いたものでなければ、消さずに「名前_2」に書き、警告を添える', async () => {
    await writeFile(join(allowed, '対談.srt'), '手で直した字幕');
    const res = await build();
    expect(res.srt_path).toBe(join(allowed, '対談_2.srt'));
    expect(res.report_path).toBe(join(allowed, '対談_2_修正一覧.md'));
    expect(await readFile(join(allowed, '対談.srt'), 'utf8')).toBe('手で直した字幕');
    expect(res.warnings.join('\n')).toContain('対談.srt');
    expect(await readFile(res.report_path, 'utf8')).toContain('# 修正一覧（対談）');
  });

  it('自分が書いた SRT があとで手で直されていたら、次は「名前_2」に書く', async () => {
    const first = await build();
    await writeFile(first.srt_path, '手で直した字幕');
    const second = await build();
    expect(second.srt_path).toBe(join(allowed, '対談_2.srt'));
    expect(await readFile(first.srt_path, 'utf8')).toBe('手で直した字幕');
  });

  it('書いている途中で同じ名前に他人のファイルが現れたら、上書きせずに次の名前で書き直す', async () => {
    const human = join(allowed, '対談.srt');
    const record = OutputLedger.prototype.record;
    // 修正一覧を書き終えた直後、SRT を書く前に、他人の SRT が現れる
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementationOnce(async function (this: OutputLedger, path, content) {
      await writeFile(human, '手で書いた字幕');
      return record.call(this, path, content);
    });
    const res = await build();
    expect(await readFile(human, 'utf8')).toBe('手で書いた字幕');
    expect(res.srt_path).toBe(join(allowed, '対談_2.srt'));
    expect(res.report_path).toBe(join(allowed, '対談_2_修正一覧.md'));
    expect(res.warnings.join('\n')).toContain('書いている途中');
  });

  it('修正一覧を先に書く。そのあと SRT を書けなければ、書いたファイルの名前をエラーで知らせる', async () => {
    const record = OutputLedger.prototype.record;
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementationOnce(async function (this: OutputLedger, path, content) {
      await record.call(this, path, content);
      await chmod(allowed, 0o500);
    });
    try {
      const err = await build().catch((e: unknown) => e);
      expect((err as Error).message).toContain('対談_修正一覧.md');
      expect((err as Error).message).toContain('SRT');
    } finally {
      await chmod(allowed, 0o755);
    }
    expect((await readdir(allowed)).sort()).toEqual(['対談.wav', '対談_修正一覧.md']);
  });

  it('書いたことを記録できなければ、次は別の名前に書くと警告する', async () => {
    vi.spyOn(OutputLedger.prototype, 'record').mockRejectedValue(new Error('記録のフォルダーに書けない'));
    const res = await build();
    expect(res.srt_path).toBe(join(allowed, '対談.srt'));
    expect(res.warnings.join('\n')).toContain('記録できなかった');
  });

  it('取り消された呼び出しは、何も書かずに止める', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(service.buildSrt({ jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [] }, ac.signal))
      .rejects.toThrow();
    expect(await readdir(allowed)).toEqual(['対談.wav']);
  });

  it('1行の字数から、Premiere のフォントサイズの上限を返す', async () => {
    const res = await build({ charsPerLine: 16 });
    expect(res.font_size_max).toEqual({ fhd_1920: 108, uhd_3840: 216, source: null });
  });

  it('動画なら、正確なフレームレートでフレームに合わせ、実際の横幅での上限も返す', async () => {
    const video = join(allowed, 'talk.mp4');
    await writeFile(video, 'video');
    const id = 'fedcba9876543210';
    await seedDoneJob(store, { jobId: id, sourcePath: video, media: VIDEO_MEDIA, raw: makeRaw(SENTENCES) });
    const res = monoView(await service.buildSrt({ jobId: id, lines: 1, charsPerLine: 20, corrections: [], review: [] }));
    expect(res.settings.frame_rate).toBe('30000/1001');
    expect(res.font_size_max.source).toEqual({ width: 1280, px: 57 });
    const frame = 1001 / 30000;
    for (const c of readSrt(await readFile(res.srt_path, 'utf8'))) {
      // ミリ秒に丸める前はフレームの境目にある
      expect(Math.abs(c.s / frame - Math.round(c.s / frame))).toBeLessThan(0.02);
    }
  });

  it('元のファイルが書き換えられていたら、警告を添える', async () => {
    await writeFile(source, 'audio, exported again');
    const res = await build();
    expect(res.warnings.join('\n')).toContain('書き換えられています');
  });

  it('元のファイルが無くなっていても、元のフォルダーに書き、警告を添える', async () => {
    await rm(source);
    const res = await build();
    expect(res.warnings.join('\n')).toContain('見つかりません');
    expect((await readdir(allowed)).sort()).toEqual(['対談.srt', '対談_修正一覧.md']);
  });

  it('元のフォルダーが許可から外れていたら、書かずに path_not_allowed', async () => {
    const strict = new SubtitleService({ config: { allowedDirs: [join(root, 'other')] }, store });
    await mkdir(join(root, 'other'));
    await expect(strict.buildSrt({ jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [] }))
      .rejects.toMatchObject({ code: 'path_not_allowed' });
    expect(await readdir(allowed)).toEqual(['対談.wav']);
  });

  it('点検の問題は先頭の30件だけを返し、残りの件数を添える', async () => {
    // 1字0.05秒の早口（1秒20字）なので、どの字幕も「速い」になる
    const fast = makeRaw(Array.from({ length: 20 }, () => SENTENCES).flat()).replace(
      /\[\s*([\d.]+) -\s*([\d.]+)\]/g,
      (_m, s: string) => `[${(Number(s) / 4).toFixed(2)} - ${(Number(s) / 4 + 0.05).toFixed(2)}]`,
    );
    await writeFile(store.paths(JOB).raw, fast);
    const res = await build();
    expect(res.check.issue_count).toBeGreaterThan(30);
    expect(res.check.issues).toHaveLength(30);
    expect(res.check.omitted).toBe(res.check.issue_count - 30);
  });
});
