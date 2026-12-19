import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { failedJobMessage, JobTextLoader } from '../src/jobText.js';
import { JobStore } from '../src/jobs/store.js';
import { enterPhase, fail, finish, newJob } from '../src/jobs/transitions.js';
import { AUDIO_MEDIA, makeRaw, makeTmpDir, removeDir, seedDoneJob } from './helpers.js';
import { bleedCase, oneHumpLevels, seedSplitJob } from './splitJob.js';
import { BACKCHANNEL_NOTE, OVERLAP_NOTE } from '../src/splitNotes.js';
import { writeLevels } from '../src/stereo/levels.js';
import { speakersMark } from '../src/jobs/speakers.js';
import { convertRaw } from '../src/srt/convert.js';

const JOB = '0123456789abcdef';
let root: string;
let store: JobStore;
let loader: JobTextLoader;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  store = new JobStore(join(root, 'jobs'));
  loader = new JobTextLoader(store);
});

afterEach(async () => {
  await removeDir(root);
});

const job = (state: 'queued' | 'running' | 'failed') => {
  const rec = newJob({ jobId: JOB, sourcePath: join(root, 'a.wav'), media: AUDIO_MEDIA, ownerPid: process.pid, now: new Date() });
  if (state === 'queued') return rec;
  if (state === 'running') return enterPhase(rec, 'transcribe', new Date());
  return fail(rec, { message: 'x', exitCode: 1, stderrTail: '' }, new Date());
};

describe('JobTextLoader', () => {
  it('文字起こしの結果を文に分けて返す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['一つ目の文です。', '二つ目です。']) });
    const { rec, segments } = await loader.load(JOB);
    expect(rec.jobId).toBe(JOB);
    expect(segments.map((s) => [s.id, s.text])).toEqual([[1, '一つ目の文です。'], [2, '二つ目です。']]);
  });

  it('知らない受付番号は job_not_found', async () => {
    await expect(loader.load('ffffffffffffffff')).rejects.toMatchObject({ code: 'job_not_found' });
    await expect(loader.load('../etc')).rejects.toMatchObject({ code: 'job_not_found' });
  });

  it.each([
    ['queued', 'transcribe_status'],
    ['running', 'transcribe_status'],
    ['failed', 'transcribe_start'],
  ] as const)('%s のジョブは job_not_done で、次に呼ぶツールを伝える', async (state, next) => {
    await store.write(job(state));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_done' });
    expect((err as Error).message).toContain(next);
  });

  it('モノラルの失敗したジョブは、今までどおりの文で伝える（モノラルの動きは変えない）', async () => {
    await store.write(job('failed'));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect((err as Error).message).toBe('文字起こしに失敗しています（x）。transcribe_start でやり直してください');
  });

  it('話者ごとに分けるジョブの失敗は、理由のあとに、理由を確かめてから transcribe_start を呼び直すよう伝える', async () => {
    const rec = newJob({ jobId: JOB, sourcePath: join(root, 'a.wav'), media: AUDIO_MEDIA, ownerPid: process.pid, now: new Date(), split: 'left_right' });
    await store.write(fail(rec, { message: 'x', exitCode: 1, stderrTail: '' }, new Date()));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect((err as Error).message).toBe('文字起こしに失敗しています（x）。理由を確かめてから transcribe_start を呼び直してください');
  });

  it('失敗の理由が自分で次にすることを言っていれば、それと食い違う言葉を足さない', async () => {
    const reason = '左右の音量を測れませんでした（録音に数でない値（NaN・無限大）の標本が入っています）。'
      + '編集ソフトで音声を書き出し直してから、transcribe_start を呼んでください';
    const rec = newJob({ jobId: JOB, sourcePath: join(root, 'a.wav'), media: AUDIO_MEDIA, ownerPid: process.pid, now: new Date(), split: 'left_right' });
    await store.write(fail(rec, { message: reason, exitCode: null, stderrTail: '' }, new Date()));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_done' });
    const message = (err as Error).message;
    expect(message).toBe(`文字起こしに失敗しています: ${reason}`);
    expect(message.split('transcribe_start')).toHaveLength(2);
    expect(message).not.toContain('やり直してください');
  });

  it.each([
    ['理由の無い失敗', undefined, '文字起こしに失敗しています（理由不明）。理由を確かめてから transcribe_start を呼び直してください'],
    ['空の結果', '文字起こしの結果が空でした（音声に話し声が入っているか確かめてください）',
      '文字起こしに失敗しています（文字起こしの結果が空でした（音声に話し声が入っているか確かめてください））。理由を確かめてから transcribe_start を呼び直してください'],
    ['処理中のエラー', '処理中にエラーが起きました: 前の文字起こしを止められませんでした。しばらくしてから transcribe_start でやり直してください',
      '文字起こしに失敗しています: 処理中にエラーが起きました: 前の文字起こしを止められませんでした。しばらくしてから transcribe_start でやり直してください'],
  ] as const)('failedJobMessage（%s）', (_, reason, want) => {
    expect(failedJobMessage(reason)).toBe(want);
  });

  it('完了しているのに結果のファイルが無ければ、transcribe_start からやり直すよう伝える', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    await rm(store.paths(JOB).raw);
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_found' });
    expect((err as Error).message).toContain('transcribe_start');
  });

  it('同じ結果は読み直さずに使い回す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    const first = await loader.load(JOB);
    expect((await loader.load(JOB)).segments).toBe(first.segments);
  });

  it('同時に読まれても、文に分けるのは1回だけ', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    const [a, b] = await Promise.all([loader.load(JOB), loader.load(JOB)]);
    expect(b.segments).toBe(a.segments);
  });

  it('読めなかったことは覚えず、次の呼び出しでは読み直す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    const raw = store.paths(JOB).raw;
    await chmod(raw, 0o000);
    try {
      await expect(loader.load(JOB)).rejects.toThrow();
    } finally {
      await chmod(raw, 0o644);
    }
    expect((await loader.load(JOB)).segments.map((s) => s.text)).toEqual(['文です。']);
  });

  it('文字起こしがやり直されて結果が変わったら、読み直す', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    await loader.load(JOB);
    await writeFile(store.paths(JOB).raw, makeRaw(['別の文です。', 'もう一つ。']));
    const again = await loader.load(JOB);
    expect(again.segments.map((s) => s.text)).toEqual(['別の文です。', 'もう一つ。']);
  });
});

describe('JobTextLoader（話者ごとに分けたジョブ）', () => {
  const seed = (over: Partial<Parameters<typeof seedSplitJob>[1]> = {}) =>
    seedSplitJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), ...bleedCase('cross-match'), ...over });

  it('左右を話者ごとの文にし、時刻の順に並べて通しの番号を振る', async () => {
    await seed();
    const { segments, split } = await loader.load(JOB);
    expect(split).not.toBeNull();
    expect(segments.map((s) => s.id)).toEqual(segments.map((_, k) => k + 1));
    expect(split!.segments.map((s) => s.segment)).toEqual(segments);
    expect(new Set(split!.segments.map((s) => s.speaker))).toEqual(new Set(['L', 'R']));
    const starts = segments.map((s) => s.s);
    expect(starts).toEqual(starts.toSorted((a, b) => a - b));
    expect(split!.missing).toEqual({ L: null, R: null });
    expect(split!.attributed).toBe(true);
  });

  it('両方に残した単語のある文に「かぶり?」、短いターンに「あいづち?」を付ける', async () => {
    await seed();
    const notes = (await loader.load(JOB)).split!.segments.flatMap((s) => s.notes);
    expect(notes).toContain(OVERLAP_NOTE);
    expect(notes).toContain(BACKCHANNEL_NOTE);
  });

  it('相手の声のかぶりと判定した言葉は、文に入れない', async () => {
    await seed();
    const { split } = await loader.load(JOB);
    const text = (side: 'L' | 'R') => split!.segments.filter((s) => s.speaker === side).map((s) => s.segment.text).join('');
    // 左の「ぶ」と右の「ぴ」は、相手のマイクに入っただけの小さな声。左の「ころころ」と右の「さくらぎ」は、相手の言葉の写し（材料の作り）
    expect(text('L')).toContain('さくらぎ');
    expect(text('L')).not.toMatch(/ぶ|ころころ/);
    expect(text('R')).toContain('ころころ');
    expect(text('R')).not.toMatch(/ぴ|さくらぎ/);
  });

  it('話し声が文字にならなかった側は空にし、もう一方だけを返す', async () => {
    await seed({ rawR: '', empty: { L: false, R: true } });
    const { split } = await loader.load(JOB);
    expect(split!.segments.every((s) => s.speaker === 'L')).toBe(true);
    expect(split!.segments.length).toBeGreaterThan(0);
    expect(split!.missing).toEqual({ L: null, R: 'no_speech' });
  });

  it('左右の音量の差から2人を見分けられなければ not_two_speakers（1つのSRTにする呼び方を添える）', async () => {
    await seed({ levels: oneHumpLevels() });
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'not_two_speakers' });
    expect((err as Error).message).toContain('split: "none"');
  });

  it('手順1の形（version 1）の結果は、transcribe_start からやり直すよう伝える', async () => {
    await seed();
    await writeFile(store.paths(JOB).speakers, JSON.stringify({ version: 1, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' } }));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_found' });
    expect((err as Error).message).toContain('transcribe_start');
  });

  it.each(['levels', 'speakers'] as const)('結果のファイル（%s）が無ければ job_not_found', async (name) => {
    await seed();
    await rm(store.paths(JOB)[name]);
    await expect(loader.load(JOB)).rejects.toMatchObject({ code: 'job_not_found' });
  });

  it('片側に話し声が無く、左右の音量から2人を見分けられなければ、もう一方の言葉をすべて残し、見分けられなかったことを伝える', async () => {
    const { rawL } = bleedCase('cross-match');
    await seed({ rawR: '', empty: { L: false, R: true }, levels: oneHumpLevels() });
    const { split } = await loader.load(JOB);
    expect(split!.missing).toEqual({ L: null, R: 'no_speech' });
    expect(split!.segments.every((s) => s.speaker === 'L')).toBe(true);
    // かぶりと判定する言葉も含め、左の言葉をすべて残す（1つのSRTのときと同じ文）
    expect(split!.segments.map((s) => s.segment.text)).toEqual(convertRaw(rawL).segments.map((s) => s.text));
    expect(split!.segments.flatMap((s) => s.notes)).not.toContain(OVERLAP_NOTE);
    expect(split!.warnings).toEqual([expect.stringContaining('見分けられませんでした')]);
    expect(split!.attributed).toBe(false);
  });

  it('左右とも話し声があって2人を見分けられなければ、片側が空のときのようには扱わず not_two_speakers', async () => {
    await seed({ levels: oneHumpLevels(), empty: { L: false, R: false } });
    await expect(loader.load(JOB)).rejects.toMatchObject({ code: 'not_two_speakers' });
  });

  it('音量のファイルが途中で切れていれば（しるしのフレームの数より短い）job_not_found', async () => {
    await seed();
    const p = store.paths(JOB);
    const bytes = await readFile(p.levels);
    await writeFile(p.levels, bytes.subarray(0, bytes.length - 16));
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_found' });
    expect((err as Error).message).toContain('transcribe_start');
  });

  it('音量のファイルが壊れていれば job_not_found', async () => {
    await seed();
    await writeFile(store.paths(JOB).levels, 'abc');
    const err = await loader.load(JOB).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'job_not_found' });
  });

  it('同じ結果は使い回し、音量が変われば読み直す', async () => {
    await seed();
    const first = await loader.load(JOB);
    expect((await loader.load(JOB)).segments).toBe(first.segments);
    const other = oneHumpLevels();
    await writeLevels(store.paths(JOB).levels, other);
    await writeFile(store.paths(JOB).speakers, JSON.stringify(speakersMark({ L: false, R: false }, other.n)));
    await expect(loader.load(JOB)).rejects.toMatchObject({ code: 'not_two_speakers' });
  });

  it('較正で気になったことは、日本語にして warnings で返す', async () => {
    await seed(bleedCase('random-40'));
    const { split } = await loader.load(JOB);
    expect(split!.warnings).toEqual([expect.stringContaining('左（L）のマイクでは')]);
  });

  it('言葉がすべて相手の声のかぶりだった側は、all_bleed', async () => {
    // 右の文字起こしを、左の人が話している（左の音量が大きい）ところの言葉だけにする
    await seed({ rawR: 'さくらぎげみぬ\n[   10.00 -    10.48] さくらぎ\n[   10.48 -    10.80] げみぬ\n' });
    const { split } = await loader.load(JOB);
    expect(split!.missing).toEqual({ L: null, R: 'all_bleed' });
    expect(split!.segments.every((s) => s.speaker === 'L')).toBe(true);
  });

  it('1つのSRTにするジョブには split が無い', async () => {
    await seedDoneJob(store, { jobId: JOB, sourcePath: join(root, 'a.wav'), raw: makeRaw(['文です。']) });
    expect((await loader.load(JOB)).split).toBeNull();
  });
});
