import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobStore } from '../src/jobs/store.js';
import { readSrt } from '../src/srt/srtFile.js';
import { SubtitleService, type BuildRequest, type BuildView, type SplitBuildView } from '../src/subtitleService.js';
import { makeRaw, makeTmpDir, removeDir, seedDoneJob } from './helpers.js';
import { bleedCase, oneHumpLevels, seedSplitJob } from './splitJob.js';

const JOB = '0123456789abcdef';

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
  await seedSplitJob(store, {
    jobId: JOB, sourcePath: source, ...bleedCase('cross-match'), stamp: { size: info.size, mtimeMs: info.mtimeMs },
  });
  service = new SubtitleService({ config: { allowedDirs: [allowed] }, store });
});

afterEach(async () => {
  await removeDir(root);
});

const build = async (over: Partial<BuildRequest> = {}): Promise<SplitBuildView> => {
  const res = await service.buildSrt({ jobId: JOB, lines: 2, charsPerLine: 20, corrections: [], review: [], ...over });
  if (!('speakers' in res)) throw new Error('話者ごとの結果が返りませんでした');
  return res;
};

/** get_text の表の行 → [番号, 話者, 本文, 注] */
async function rows(): Promise<[number, string, string, string][]> {
  const page = await service.getText(JOB, 0, 300);
  return page.text.split('\n').filter(Boolean).map((l) => {
    const c = l.split('\t');
    return [Number(c[0]), c[1]!, c[4]!, c[5]!];
  });
}

const idOf = async (speaker: string, text: string) => (await rows()).find((r) => r[1] === speaker && r[2] === text)![0];
const srtText = async (path: string) => readSrt(await readFile(path, 'utf8')).map((c) => c.lines.join('')).join('／');

describe('SubtitleService.getText（話者ごとに分けたジョブ）', () => {
  it('番号・話者・開始・終了・本文・注の6列で返し、見出しに伝えることを添える', async () => {
    const page = await service.getText(JOB, 0, 300);
    const lines = page.text.split('\n').filter(Boolean);
    expect(lines.length).toBe(page.total_sentences);
    expect(lines.every((l) => l.split('\t').length === 6)).toBe(true);
    expect(lines[0]).toMatch(/^1\t[LR]\t\d:\d\d:\d\d\.\d\t/);
    expect(page.split?.notes.join('')).toContain('相手の声のかぶりと判定した言葉は、表に出していません');
    expect(await rows()).toContainEqual([expect.any(Number), 'R', 'はい', 'あいづち?']);
  });

  it('話し声が文字にならなかった側は、見出しで伝える', async () => {
    await seedSplitJob(store, { jobId: JOB, sourcePath: source, ...bleedCase('cross-match'), rawR: '', empty: { L: false, R: true } });
    const page = await service.getText(JOB);
    expect(page.split?.notes.join('')).toContain('右（R）のマイクの話し声は、文字になりませんでした');
    // 字幕は無し、と断定しない（speaker_overrides でその人に移せば作る）
    expect(page.split?.notes.join('')).toContain('speaker_overrides でその人に移さない限り字幕は作りません');
    expect((await rows()).every((r) => r[1] === 'L')).toBe(true);
  });

  it('片側に話し声が無く2人を見分けられなかったときは、かぶりを除いたとは言わず、すべて残したことを伝える', async () => {
    await seedSplitJob(store, {
      jobId: JOB, sourcePath: source, ...bleedCase('cross-match'), rawR: '', empty: { L: false, R: true }, levels: oneHumpLevels(),
    });
    const notes = (await service.getText(JOB)).split?.notes.join('') ?? '';
    expect(notes).not.toContain('相手の声のかぶりと判定した言葉は、表に出していません');
    expect(notes).toContain('相手の声のかぶりを除かずに、すべて残しました');
  });

  it('文が1つも無くても（片側は話し声なし、もう一方はすべてかぶり）、見出しに伝えることを添える', async () => {
    // 左は、右の音量が大きい区間の小さな声「ぶ」だけ
    const rawL = 'ぶぶ\n[   11.20 -    11.40] ぶ\n[   14.00 -    14.20] ぶ\n';
    await seedSplitJob(store, { jobId: JOB, sourcePath: source, ...bleedCase('cross-match'), rawL, rawR: '', empty: { L: false, R: true } });
    const page = await service.getText(JOB);
    expect(page).toMatchObject({ total_sentences: 0, count: 0, next_offset: null, text: '' });
    const notes = page.split?.notes.join('') ?? '';
    expect(notes).toContain('左（L）のマイクの言葉は、すべて相手の声のかぶりと判定しました');
    expect(notes).toContain('右（R）のマイクの話し声は、文字になりませんでした');
  });
});

describe('SubtitleService.buildSrt（話者ごとに分けたジョブ）', () => {
  it('話者ごとに SRT と修正一覧を書く（名前_L・名前_R）', async () => {
    const res = await build();
    expect(res.speakers.L?.srt_path).toBe(join(allowed, '対談_L.srt'));
    expect(res.speakers.R?.report_path).toBe(join(allowed, '対談_R_修正一覧.md'));
    expect((await readdir(allowed)).sort()).toEqual(['対談.wav', '対談_L.srt', '対談_L_修正一覧.md', '対談_R.srt', '対談_R_修正一覧.md']);
    expect(await readFile(join(allowed, '対談_L_修正一覧.md'), 'utf8')).toContain('# 修正一覧（対談_L）');
    expect(res.speakers.L?.cue_count).toBe(readSrt(await readFile(join(allowed, '対談_L.srt'), 'utf8')).length);
    const left = await srtText(join(allowed, '対談_L.srt'));
    expect(left).toContain('さくらぎ');
    expect(left).not.toContain('はい');
    expect(await srtText(join(allowed, '対談_R.srt'))).toContain('はい');
    expect(res.skipped_speakers).toEqual([]);
    expect(res.message).toContain('左');
  });

  it('右の文への修正は、右の SRT と右の修正一覧に入る（修正で話者が消えない）', async () => {
    const id = await idOf('R', 'ころころさづげみ');
    const res = await build({ corrections: [{ id, before: 'さづげみ', after: 'さづげむ', note: '例' }] });
    expect(await srtText(join(allowed, '対談_R.srt'))).toContain('ころころさづげむ');
    expect(await readFile(join(allowed, '対談_R_修正一覧.md'), 'utf8')).toContain('| さづげみ | さづげむ | 例 |');
    expect(await readFile(join(allowed, '対談_L_修正一覧.md'), 'utf8')).toContain('## 直した箇所（0件）');
    expect(res.speakers.R?.corrections.applied).toBe(1);
    expect(res.corrections.applied).toBe(1);
  });

  it('無い番号への修正は、全体の rejected に返し、どちらの修正一覧にも載せない', async () => {
    const res = await build({ corrections: [{ id: 999, before: 'a', after: 'b' }], review: [{ id: 998, text: 'x' }] });
    expect(res.corrections.rejected).toEqual([{ id: 999, before: 'a', after: 'b', reason: 'その番号の文がない' }]);
    expect(res.warnings.join('\n')).toContain('review の番号 998 の文が無い');
    expect(await readFile(join(allowed, '対談_L_修正一覧.md'), 'utf8')).not.toContain('適用できなかった');
  });

  it('drop で消し、speaker_overrides で付け替え、修正一覧に表を足す', async () => {
    const drop = await idOf('L', 'さくらぎげみぬ');
    const move = await idOf('R', 'これげ。');
    const res = await build({ drop: [drop], speakerOverrides: [{ id: move, speaker: 'L' }] });
    const left = await srtText(join(allowed, '対談_L.srt'));
    expect(left).not.toContain('さくらぎ');
    expect(left).toContain('これげ');
    expect(await srtText(join(allowed, '対談_R.srt'))).not.toContain('これげ');
    expect(res.edits).toMatchObject({ dropped: 1, backchannels_dropped: 0, moved: 1, rejected: [] });
    const md = await readFile(join(allowed, '対談_L_修正一覧.md'), 'utf8');
    expect(md).toContain('## 消した文（1件）');
    expect(md).toContain('## ほかの話者から移した文（1件）');
  });

  it('backchannels: drop で「あいづち?」の文をまとめて消す', async () => {
    const res = await build({ backchannels: 'drop' });
    expect(await srtText(join(allowed, '対談_R.srt'))).not.toContain('はい');
    expect(res.edits.backchannels_dropped).toBe((await rows()).filter((r) => r[3].includes('あいづち?')).length);
  });

  it('当てられない指定は、止めずに edits.rejected で返す', async () => {
    const res = await build({ drop: [999], speakerOverrides: [{ id: 998, speaker: 'L' }] });
    expect(res.edits.rejected).toEqual([
      { id: 999, field: 'drop', reason: 'その番号の文がない' },
      { id: 998, field: 'speaker_overrides', reason: 'その番号の文がない' },
    ]);
    expect(res.message).toContain('当てられなかった');
  });

  it('1つでも人のファイルがあれば、全部を同じ番号（名前_2_L など）で書く', async () => {
    await writeFile(join(allowed, '対談_R.srt'), '人の字幕');
    const res = await build();
    expect(res.speakers.L?.srt_path).toBe(join(allowed, '対談_2_L.srt'));
    expect(res.speakers.R?.srt_path).toBe(join(allowed, '対談_2_R.srt'));
    expect(await readFile(join(allowed, '対談_R.srt'), 'utf8')).toBe('人の字幕');
    expect(res.warnings.join('\n')).toContain('対談_2_L.srt');
  });

  it('文の無い話者は書かずに、skipped_speakers で知らせる', async () => {
    await seedSplitJob(store, { jobId: JOB, sourcePath: source, ...bleedCase('cross-match'), rawR: '', empty: { L: false, R: true } });
    const res = await build();
    expect(res.speakers.R).toBeUndefined();
    expect(res.skipped_speakers).toEqual([{ speaker: 'R', reason: expect.stringContaining('文字になりませんでした') }]);
    expect((await readdir(allowed)).sort()).toEqual(['対談.wav', '対談_L.srt', '対談_L_修正一覧.md']);
    expect(res.warnings.join('\n')).toContain('その人の字幕はありません');
  });

  it('全部の文を消したら、何も書かずに、消した数と載せられなかった修正の数を知らせる', async () => {
    const all = (await rows()).map((r) => r[0]);
    const first = await idOf('L', 'さくらぎげみぬ');
    const res = await build({ drop: all, corrections: [{ id: first, before: 'さくらぎ', after: 'さくらび' }], review: [{ id: all[1]!, text: 'x' }] });
    expect(res.speakers).toEqual({});
    expect(res.skipped_speakers.map((s) => s.speaker)).toEqual(['L', 'R']);
    expect(await readdir(allowed)).toEqual(['対談.wav']);
    expect(res.message).toContain('書き出しませんでした');
    expect(res.message).toContain(`drop で${all.length}文`);
    expect(res.message).toContain('修正1件・要確認1件');
  });

  it('前に書いた話者の字幕は、今回その人の字幕が無ければ、このサーバーが書いたまま変わっていないときだけ消す', async () => {
    await build();
    const rightIds = (await rows()).filter((r) => r[1] === 'R').map((r) => r[0]);
    const res = await build({ drop: rightIds });
    expect(res.speakers.R).toBeUndefined();
    expect((await readdir(allowed)).sort()).toEqual(['対談.wav', '対談_L.srt', '対談_L_修正一覧.md']);
    expect(res.warnings.join('\n')).toContain('対談_R.srt・対談_R_修正一覧.md を消しました');
  });

  it('前に書いた話者の字幕が直されていれば、消さずに残して知らせる（同じ番号の組の全部が使える番号を選ぶ）', async () => {
    await build();
    await writeFile(join(allowed, '対談_R.srt'), '人が直した字幕');
    const rightIds = (await rows()).filter((r) => r[1] === 'R').map((r) => r[0]);
    const res = await build({ drop: rightIds });
    // 右の名前が人のファイルなので、左も含めて組ごと次の番号にする
    expect(res.speakers.L?.srt_path).toBe(join(allowed, '対談_2_L.srt'));
    expect(await readFile(join(allowed, '対談_R.srt'), 'utf8')).toBe('人が直した字幕');
  });

  it('字幕を作らなかった話者の文への修正・要確認・消した文は、もう一方の修正一覧に載せ、番号を知らせる', async () => {
    const all = await rows();
    const rightIds = all.filter((r) => r[1] === 'R').map((r) => r[0]);
    const target = all.find((r) => r[1] === 'R' && r[2] === 'ころころさづげみ')![0];
    const res = await build({
      drop: rightIds,
      corrections: [{ id: target, before: 'さづげみ', after: 'さづげむ', note: '例' }],
      review: [{ id: target, text: 'ころころ', note: '聞き直す' }],
    });
    const md = await readFile(join(allowed, '対談_L_修正一覧.md'), 'utf8');
    expect(md).toContain('## 右（R）の人（字幕なし）');
    expect(md).toContain('| さづげみ | さづげむ | 例 |');
    expect(md).toContain('| ころころ | 聞き直す |');
    expect(md).toContain(`### 消した文（${rightIds.length}件）`);
    // 番号を挙げるのは修正と要確認の文だけ。消した文は数だけ（長い番号の並びにしない）
    expect(res.warnings).toContain(
      `右（R）の人の字幕は作らなかったので、その人の文への修正・要確認（番号 ${target}）と、消した文（${rightIds.length}文）は、`
        + '左（L）の修正一覧の「右（R）の人（字幕なし）」に載せました',
    );
  });

  it('字幕を作らなかった話者に、消した文しか無ければ、数だけを知らせる', async () => {
    const rightIds = (await rows()).filter((r) => r[1] === 'R').map((r) => r[0]);
    const res = await build({ drop: rightIds });
    expect(res.warnings).toContain(
      `右（R）の人の字幕は作らなかったので、その人の消した文（${rightIds.length}文）は、左（L）の修正一覧の「右（R）の人（字幕なし）」に載せました`,
    );
  });

  it('片側に話し声が無く2人を見分けられなかったときは、build_srt の警告でも、すべて残したことを伝える', async () => {
    await seedSplitJob(store, {
      jobId: JOB, sourcePath: source, ...bleedCase('cross-match'), rawR: '', empty: { L: false, R: true }, levels: oneHumpLevels(),
    });
    const res = await build();
    expect(res.warnings.join('\n')).toContain('相手の声のかぶりを除かずに、すべて残しました');
  });

  it('2人を見分けられたときは、その警告を出さない', async () => {
    const res = await build();
    expect(res.warnings.join('\n')).not.toContain('見分けられませんでした');
  });
});

describe('SubtitleService.buildSrt（1つのSRTにするジョブに、話者ごとの指定を渡したとき）', () => {
  it('使わずに、警告で知らせる', async () => {
    const id = 'fedcba9876543210';
    await seedDoneJob(store, { jobId: id, sourcePath: join(allowed, 'one.wav'), raw: makeRaw(['文です。']) });
    const res = await service.buildSrt({ jobId: id, lines: 2, charsPerLine: 20, corrections: [], review: [], drop: [1] }) as BuildView;
    expect(res.warnings.join('\n')).toContain('話者ごとに分けたジョブ');
    expect(await readFile(res.srt_path, 'utf8')).toContain('文です');
    const plain = await service.buildSrt({ jobId: id, lines: 2, charsPerLine: 20, corrections: [], review: [], backchannels: 'keep' }) as BuildView;
    expect(plain.warnings).toEqual(['元のファイルが見つかりません（' + join(allowed, 'one.wav') + '）。字幕は元のファイルがあったフォルダーに書きました']);
  });
});
