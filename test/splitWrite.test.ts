import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OutputLedger, outputPaths } from '../src/outputs.js';
import { writeSpeakers, type WriteContext } from '../src/splitWrite.js';
import { makeTmpDir, removeDir } from './helpers.js';

let root: string;
let allowed: string;
let ctx: WriteContext;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
  ctx = { base: outputPaths(join(allowed, '対談.wav')), ledger: new OutputLedger(join(root, 'outputs.json')), allowedDirs: [allowed] };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(root);
});

const LEFT = { side: 'L' as const, srt: '左の字幕', report: '左の一覧' };
const RIGHT = { side: 'R' as const, srt: '右の字幕', report: '右の一覧' };
const list = async () => (await readdir(allowed)).sort();

const N1 = ['対談_L.srt', '対談_L_修正一覧.md', '対談_R.srt', '対談_R_修正一覧.md'];
const earlier = (files: readonly string[]) => `前に書いた ${files.join('・')} が残っています（今回の字幕とは別物です）。要らなければ消してください`;
const blocked = (files: readonly string[], to: readonly string[]) =>
  `${files.join('・')} が、このサーバーの書いたものではない（または書いたあとで直された）ので、消さずに ${to.join('・')} に書きました`;

describe('writeSpeakers（話者ごとの字幕を書き、作らなかった話者の前のファイルを片付ける）', () => {
  it('左右とも書く', async () => {
    const res = await writeSpeakers(ctx, [LEFT, RIGHT]);
    expect(res.written?.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_L.srt'), join(allowed, '対談_R.srt')]);
    expect(res.warnings).toEqual([]);
  });

  it('同じ字幕を書き直すだけなら、警告は無い', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    const res = await writeSpeakers(ctx, [{ ...LEFT, srt: '左の字幕2' }, RIGHT]);
    expect(res.warnings).toEqual([]);
    expect(await list()).toEqual(N1);
  });

  it('片側だけ書くときも、番号は左右の全部のファイルが使える番号にし、番号を上げた元のファイルの名前を知らせる', async () => {
    await writeFile(join(allowed, '対談_R_修正一覧.md'), '人のメモ');
    const res = await writeSpeakers(ctx, [LEFT]);
    expect(res.written?.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_2_L.srt')]);
    expect(res.warnings).toEqual([blocked(['対談_R_修正一覧.md'], ['対談_2_L.srt', '対談_2_L_修正一覧.md'])]);
    expect(await readFile(join(allowed, '対談_R_修正一覧.md'), 'utf8')).toBe('人のメモ');
  });

  it('前に書いた右のファイルは、書いたまま変わっていなければ消す', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    const res = await writeSpeakers(ctx, [LEFT]);
    expect(await list()).toEqual(['対談_L.srt', '対談_L_修正一覧.md']);
    expect(res.warnings).toEqual([expect.stringContaining('対談_R.srt・対談_R_修正一覧.md を消しました')]);
  });

  it('右の字幕が直されていて片側だけ書くときは、直されたファイルを番号を上げた理由として知らせ、書いたまま残した3つを1つの警告で知らせる', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    await writeFile(join(allowed, '対談_R.srt'), '人が直した字幕');
    const res = await writeSpeakers(ctx, [LEFT]);
    expect(res.written?.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_2_L.srt')]);
    // 直されたファイルは人のものなので「要らなければ消して」とは言わない（番号を上げた理由として挙げるだけ）
    expect(res.warnings).toEqual([
      blocked(['対談_R.srt'], ['対談_2_L.srt', '対談_2_L_修正一覧.md']),
      earlier(['対談_L.srt', '対談_L_修正一覧.md', '対談_R_修正一覧.md']),
    ]);
    // このサーバーのファイルでも、選んだ番号のものでなければ消さない
    expect(await list()).toEqual(['対談_2_L.srt', '対談_2_L_修正一覧.md', ...N1]);
    expect(await readFile(join(allowed, '対談_R.srt'), 'utf8')).toBe('人が直した字幕');
  });

  it('前に別の番号で書いたファイルが残っていれば、番号がいくつでも知らせる', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    await writeFile(join(allowed, '対談_R.srt'), '人が直した字幕');
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    await rm(join(allowed, '対談_R.srt'));
    const res = await writeSpeakers(ctx, [LEFT, RIGHT]);
    expect(res.written?.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_L.srt'), join(allowed, '対談_R.srt')]);
    expect(res.warnings).toEqual([earlier(['対談_2_L.srt', '対談_2_L_修正一覧.md', '対談_2_R.srt', '対談_2_R_修正一覧.md'])]);
  });

  it('書いているあいだに右のファイルが直されたら、消さずに残して名前を知らせる', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    const record = OutputLedger.prototype.record;
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementation(async function (this: OutputLedger, path, content) {
      await record.call(this, path, content);
      if (path === join(allowed, '対談_L.srt')) await writeFile(join(allowed, '対談_R.srt'), '人が直した字幕');
    });
    const res = await writeSpeakers(ctx, [LEFT]);
    expect(await readFile(join(allowed, '対談_R.srt'), 'utf8')).toBe('人が直した字幕');
    expect(await list()).toEqual(['対談_L.srt', '対談_L_修正一覧.md', '対談_R.srt']);
    expect(res.warnings).toEqual([
      expect.stringContaining('対談_R_修正一覧.md を消しました'),
      expect.stringContaining('対談_R.srt は、このサーバーの書いたものではない（または書いたあとで直された）ので消さずに残しました'),
    ]);
    expect(res.warnings.join('\n')).not.toContain('要らなければ消して');
  });

  it('書いているあいだに右の名前に人のファイルが現れたら、消さずに残して知らせる', async () => {
    const record = OutputLedger.prototype.record;
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementation(async function (this: OutputLedger, path, content) {
      await record.call(this, path, content);
      if (path === join(allowed, '対談_L.srt')) await writeFile(join(allowed, '対談_R.srt'), '人の字幕');
    });
    const res = await writeSpeakers(ctx, [LEFT]);
    expect(await readFile(join(allowed, '対談_R.srt'), 'utf8')).toBe('人の字幕');
    expect(res.warnings).toEqual([expect.stringContaining('対談_R.srt は、このサーバーの書いたものではない')]);
  });

  it('何も書かないときも、左右の前のファイル（書いたまま）を片付ける', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    const res = await writeSpeakers(ctx, []);
    expect(res.written).toBeNull();
    expect(await list()).toEqual([]);
    expect(res.warnings).toHaveLength(2);
  });

  it('何も書かず、前の番号に直されたファイルがあれば、何も消さずに書いたまま残した3つを知らせる（直されたものは挙げない）', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    await writeFile(join(allowed, '対談_R.srt'), '人が直した字幕');
    const res = await writeSpeakers(ctx, []);
    expect(res).toEqual({ written: null, warnings: [earlier(['対談_L.srt', '対談_L_修正一覧.md', '対談_R_修正一覧.md'])] });
    expect(await list()).toEqual(N1);
  });

  it('何も書かず、使える番号も無ければ、何も消さない（前に書いたファイルは知らせる）', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    await writeFile(join(allowed, '対談_L.srt'), '人が直した字幕');
    await Promise.all(Array.from({ length: 98 }, (_, k) => writeFile(join(allowed, `対談_${k + 2}_L.srt`), '人')));
    const res = await writeSpeakers(ctx, []);
    expect(res).toEqual({ written: null, warnings: [earlier(['対談_L_修正一覧.md', '対談_R.srt', '対談_R_修正一覧.md'])] });
  });

  it('書いた右の字幕がリンクに置き換えられていれば、リンクもリンク先も消さず、前に書いたものとしても挙げない', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    const human = join(root, '人のファイル.txt');
    await writeFile(human, '大事なメモ');
    await rm(join(allowed, '対談_R.srt'));
    await symlink(human, join(allowed, '対談_R.srt'));
    const res = await writeSpeakers(ctx, [LEFT]);
    expect(res.written?.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_2_L.srt')]);
    expect(res.warnings).toEqual([
      blocked(['対談_R.srt'], ['対談_2_L.srt', '対談_2_L_修正一覧.md']),
      earlier(['対談_L.srt', '対談_L_修正一覧.md', '対談_R_修正一覧.md']),
    ]);
    expect((await lstat(join(allowed, '対談_R.srt'))).isSymbolicLink()).toBe(true);
    expect(await readFile(human, 'utf8')).toBe('大事なメモ');
  });

  it('前に書いた修正一覧が人に直されていれば、何も書かないときも消さず、前に書いたものとしても挙げない', async () => {
    await writeSpeakers(ctx, [LEFT, RIGHT]);
    await writeFile(join(allowed, '対談_R_修正一覧.md'), '人が書き足した一覧');
    const res = await writeSpeakers(ctx, []);
    expect(res).toEqual({ written: null, warnings: [earlier(['対談_L.srt', '対談_L_修正一覧.md', '対談_R.srt'])] });
    expect(await readFile(join(allowed, '対談_R_修正一覧.md'), 'utf8')).toBe('人が書き足した一覧');
  });

  it('何も書かず、使える番号も前に書いたファイルも無ければ、何もしない', async () => {
    await Promise.all(Array.from({ length: 99 }, (_, k) => writeFile(join(allowed, k === 0 ? '対談_L.srt' : `対談_${k + 1}_L.srt`), '人')));
    const res = await writeSpeakers(ctx, []);
    expect(res).toEqual({ written: null, warnings: [] });
  });
});
