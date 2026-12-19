/**
 * Cohere が句点を打たず、2つの文が1行につながったときに、Claude が「。」を足す修正の約束。
 * 手順書（skills/srt/SKILL.md）が「半角スペースではなく「。」を足す」と決めている根拠を固める。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobStore } from '../src/jobs/store.js';
import { readSrt } from '../src/srt/srtFile.js';
import { SubtitleService } from '../src/subtitleService.js';
import { makeRaw, makeTmpDir, removeDir, seedDoneJob } from './helpers.js';
import { monoView } from './splitJob.js';

const JOB = 'fedcba9876543210';
/** 1行目は「晴れです」のあとに句点が無く、次の文につながっている */
const SENTENCES = ['今日は朝からよく晴れていましたそれで近くの公園まで散歩に行きました。', '楽しかったです。'];
const PERIOD = { id: 1, before: 'ましたそれで', after: 'ました。それで', note: '句点' };

let root: string;
let service: SubtitleService;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  const allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
  const source = join(allowed, '散歩.wav');
  await writeFile(source, 'audio');
  const info = await stat(source);
  const store = new JobStore(join(root, 'jobs'));
  await seedDoneJob(store, {
    jobId: JOB, sourcePath: source, raw: makeRaw(SENTENCES), stamp: { size: info.size, mtimeMs: info.mtimeMs },
  });
  service = new SubtitleService({ config: { allowedDirs: [allowed] }, store });
});

afterEach(async () => {
  await removeDir(root);
});

const build = async (over: Partial<Parameters<SubtitleService['buildSrt']>[0]> = {}) => {
  const res = monoView(await service.buildSrt({ jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [], ...over }));
  return { res, srt: await readFile(res.srt_path, 'utf8') };
};

/** 行は「|」、字幕の切れ目は「/」でつないだ字幕の文字 */
const flat = (srt: string) => readSrt(srt).map((c) => c.lines.join('|')).join('/');

describe('抜けた句点を「。」で足す修正', () => {
  it('前提：get_text では、句点の抜けた2文が1行（1文）につながっている', async () => {
    const page = await service.getText(JOB);
    expect(page.total_sentences).toBe(2);
    expect(page.text).toContain('ましたそれで');
  });

  it('前提：修正しなければ、字幕でも「ましたそれで」が続いたまま', async () => {
    const { srt } = await build();
    expect(flat(srt)).toContain('ましたそれで');
  });

  it('space（既定）：足した「。」は SRT に残らず、半角スペースか行・字幕の切れ目になる', async () => {
    const { res, srt } = await build({ corrections: [PERIOD] });
    expect(res.corrections.applied).toBe(1);
    expect(srt).not.toMatch(/[、。]/);
    expect(flat(srt)).toMatch(/ました[ |/]それで/);
  });

  it('keep：足した「。」が SRT に残る', async () => {
    const { srt } = await build({ corrections: [PERIOD], punctuation: 'keep' });
    expect(srt).toContain('ました。');
  });

  it('修正で半角スペースを直接入れても SRT は変わらない（スペースは消える）', async () => {
    const { srt: plain } = await build();
    const { srt: spaced } = await build({ corrections: [{ ...PERIOD, after: 'ました それで' }] });
    expect(spaced).toBe(plain);
  });
});
