import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OutputLedger, outputPaths } from '../src/outputs.js';
import {
  blockingFiles, clearLeftovers, earlierFiles, earlierWarning, leftoverWarnings, numberOf,
} from '../src/splitLeftovers.js';
import { makeTmpDir, removeDir } from './helpers.js';

let dir: string;
let ledger: OutputLedger;
beforeEach(async () => {
  dir = await makeTmpDir();
  ledger = new OutputLedger(join(dir, 'job', 'outputs.json'));
});
afterEach(async () => {
  await chmod(dir, 0o755).catch(() => undefined);
  await removeDir(dir);
});

async function ours(name: string, content = '字幕'): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  await ledger.record(path, content);
  return path;
}

describe('clearLeftovers（字幕を作らなかった話者の、前に書いたファイル）', () => {
  it('このサーバーが書いたまま変わっていないファイルは消し、無いファイルは何もしない', async () => {
    const srt = await ours('a_R.srt');
    const md = await ours('a_R_修正一覧.md');
    const res = await clearLeftovers(ledger, [srt, md, join(dir, 'none.srt')]);
    expect(res).toEqual({ removed: [srt, md], kept: [] });
    expect(await readdir(dir)).toEqual(['job']);
  });

  it('記録に無いファイル・書いたあとで直されたファイルは消さずに残す', async () => {
    const srt = await ours('a_R.srt');
    await writeFile(srt, '人が直した');
    const human = join(dir, 'a_R_修正一覧.md');
    await writeFile(human, '人のメモ');
    const res = await clearLeftovers(ledger, [srt, human]);
    expect(res).toEqual({ removed: [], kept: [srt, human] });
    expect((await readdir(dir)).sort()).toEqual(['a_R.srt', 'a_R_修正一覧.md', 'job']);
  });

  it('消せなかったファイルは、残したものとして返す', async () => {
    const sub = join(dir, 'locked');
    await mkdir(sub);
    const srt = join(sub, 'a_R.srt');
    await writeFile(srt, '字幕');
    await ledger.record(srt, '字幕');
    await chmod(sub, 0o555);
    try {
      expect(await clearLeftovers(ledger, [srt])).toEqual({ removed: [], kept: [srt] });
    } finally {
      await chmod(sub, 0o755);
    }
  });
});

describe('leftoverWarnings', () => {
  it('消したファイルと、残したファイルの名前を知らせる', () => {
    expect(leftoverWarnings({ removed: [], kept: [] }, '右（R）')).toEqual([]);
    const w = leftoverWarnings({ removed: ['/x/a_R.srt', '/x/a_R_修正一覧.md'], kept: ['/x/b_R.srt'] }, '右（R）');
    expect(w).toEqual([
      expect.stringContaining('a_R.srt・a_R_修正一覧.md を消しました'),
      expect.stringContaining('b_R.srt は'),
    ]);
    expect(w[0]).toContain('右（R）');
  });
});

describe('numberOf・blockingFiles・earlierFiles（番号と、前に書いたファイル）', () => {
  const base = () => outputPaths(join(dir, '対談.wav'));

  it('numberOf：話者ごとの名前の番号。違う名前なら null', () => {
    expect(numberOf(base(), 'L', join(dir, '対談_L.srt'))).toBe(1);
    expect(numberOf(base(), 'R', join(dir, '対談_3_R.srt'))).toBe(3);
    expect(numberOf(base(), 'L', join(dir, '対談.srt'))).toBeNull();
  });

  it('blockingFiles：n より小さい番号の、このサーバーのものではないファイルだけ', async () => {
    await ours('対談_L.srt');
    await writeFile(join(dir, '対談_R_修正一覧.md'), '人のメモ');
    await writeFile(join(dir, '対談_3_L.srt'), '人');
    expect(await blockingFiles(ledger, base(), 2)).toEqual([join(dir, '対談_R_修正一覧.md')]);
    expect(await blockingFiles(ledger, base(), 1)).toEqual([]);
  });

  it('earlierFiles：このサーバーが書いたまま変わっていないファイルだけを、番号・左右の順に。exclude は除く', async () => {
    const l2 = await ours('対談_2_L.srt');
    const r2 = await ours('対談_2_R.srt');
    const r1 = await ours('対談_R.srt');
    await writeFile(r1, '人が直した');
    const gone = await ours('対談_L.srt');
    await rm(gone);
    const md = await ours('対談_L_修正一覧.md');
    await writeFile(join(dir, '対談_R_修正一覧.md'), '人のメモ');
    // 直されたもの（r1）・人のファイル・消えたもの・exclude は挙げない
    expect(await earlierFiles(ledger, base(), [md])).toEqual([l2, r2]);
    expect(earlierWarning([])).toEqual([]);
    expect(earlierWarning([l2, r2])).toEqual(['前に書いた 対談_2_L.srt・対談_2_R.srt が残っています（今回の字幕とは別物です）。要らなければ消してください']);
  });

  it('earlierFiles：書いたファイルがリンクに置き換えられていれば、リンク先が同じ中身でも挙げない（人のファイルを消させない）', async () => {
    const r1 = await ours('対談_R.srt');
    const target = join(dir, '人のファイル.txt');
    await writeFile(target, '字幕');
    await rm(r1);
    await symlink(target, r1);
    expect(await earlierFiles(ledger, base(), [])).toEqual([]);
  });

  it('earlierFiles：書いたあとで人が直したファイルは、同じ大きさでも挙げない', async () => {
    const l1 = await ours('対談_L.srt', '字幕A');
    await writeFile(l1, '字幕B');
    expect(await earlierFiles(ledger, base(), [])).toEqual([]);
  });
});
