import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeSubtitlePair, writeSubtitleSet } from '../src/outputPair.js';
import { chooseSpeakerPaths, OutputLedger, outputPaths, speakerOutputPaths } from '../src/outputs.js';
import { makeTmpDir, removeDir } from './helpers.js';

let root: string;
let allowed: string;
let ledger: OutputLedger;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
  ledger = new OutputLedger(join(root, 'outputs.json'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeDir(root);
});

const base = () => outputPaths(join(allowed, '対談.wav'));
const TEXTS = { srt: 'SRT の中身', report: '修正一覧の中身' };

describe('writeSubtitlePair', () => {
  it('修正一覧と SRT を同じ名前で書き、両方を記録する', async () => {
    const res = await writeSubtitlePair(ledger, base(), TEXTS, [allowed]);
    expect(res.out).toEqual(base());
    expect(res.abandoned).toEqual([]);
    expect(await readFile(res.srt.path, 'utf8')).toBe(TEXTS.srt);
    expect(await readFile(res.report.path, 'utf8')).toBe(TEXTS.report);
    expect([...(await ledger.load()).keys()].sort()).toEqual([base().srt, base().report].sort());
  });

  it('記録できなくても、書いたファイルは残して結果を返し、記録できなかったファイルを知らせる', async () => {
    vi.spyOn(OutputLedger.prototype, 'record').mockRejectedValue(new Error('記録のフォルダーに書けない'));
    const res = await writeSubtitlePair(ledger, base(), TEXTS, [allowed]);
    expect(await readFile(res.srt.path, 'utf8')).toBe(TEXTS.srt);
    expect(res.unrecorded).toEqual([base().report, base().srt]);
    // 次に書くときは人のファイルとみなし、別の名前に書く
    expect((await writeSubtitlePair(ledger, base(), TEXTS, [allowed])).srt.path).toBe(join(allowed, '対談_2.srt'));
  });

  it('書くたびに人のファイルが現れ続けたら、3回でやめる（人のファイルは上書きしない）', async () => {
    const record = OutputLedger.prototype.record;
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementation(async function (this: OutputLedger, path, content) {
      await record.call(this, path, content);
      // 修正一覧を書いた直後に、同じ番号の SRT を人が置く
      if (path.endsWith('_修正一覧.md')) await writeFile(path.replace(/_修正一覧\.md$/, '.srt'), '人の字幕');
    });
    const err: unknown = await writeSubtitlePair(ledger, base(), TEXTS, [allowed]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const { message } = err as Error;
    expect(message).toContain('何度も現れた');
    // 先に書いてしまった修正一覧の名前も伝える
    expect(message).toContain('対談_修正一覧.md');
    expect(message).toContain('対談_3_修正一覧.md');
    const srts = (await readdir(allowed)).filter((f) => f.endsWith('.srt')).sort();
    expect(srts).toEqual(['対談.srt', '対談_2.srt', '対談_3.srt']);
    for (const f of srts) expect(await readFile(join(allowed, f), 'utf8')).toBe('人の字幕');
  });
});

describe('writeSubtitleSet（話者ごとの字幕を、同じ番号でまとめて書く）', () => {
  const sides = ['L', 'R'] as const;
  const choose = (known: ReadonlyMap<string, string>) => chooseSpeakerPaths(base(), sides, known);
  const SET = [{ srt: '左の字幕', report: '左の一覧' }, { srt: '右の字幕', report: '右の一覧' }];

  it('話者ごとに修正一覧と SRT を書き、全部を記録する', async () => {
    const res = await writeSubtitleSet(ledger, choose, SET, [allowed], '対談_L.srt');
    expect(res.outs).toEqual(sides.map((s) => speakerOutputPaths(base(), s)));
    expect(res.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_L.srt'), join(allowed, '対談_R.srt')]);
    expect(await readFile(join(allowed, '対談_R_修正一覧.md'), 'utf8')).toBe('右の一覧');
    expect((await ledger.load()).size).toBe(4);
    expect(res.abandoned).toEqual([]);
    expect(res.unrecorded).toEqual([]);
  });

  it('途中で人のファイルが現れたら、全部の番号を選び直す（先に書いたものは abandoned）', async () => {
    const record = OutputLedger.prototype.record;
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementation(async function (this: OutputLedger, path, content) {
      await record.call(this, path, content);
      // 左の SRT を書いた直後に、右の SRT の名前に人のファイルが現れる（1回だけ）
      if (path === join(allowed, '対談_L.srt')) await writeFile(join(allowed, '対談_R.srt'), '人の字幕');
    });
    const res = await writeSubtitleSet(ledger, choose, SET, [allowed], '対談_L.srt');
    expect(res.files.map((f) => f.srt.path)).toEqual([join(allowed, '対談_2_L.srt'), join(allowed, '対談_2_R.srt')]);
    expect(res.abandoned).toEqual([join(allowed, '対談_L_修正一覧.md'), join(allowed, '対談_L.srt'), join(allowed, '対談_R_修正一覧.md')]);
    expect(await readFile(join(allowed, '対談_R.srt'), 'utf8')).toBe('人の字幕');
  });

  it('後の話者を書けなかったら、先に書いたファイルの名前をエラーで知らせる', async () => {
    const record = OutputLedger.prototype.record;
    vi.spyOn(OutputLedger.prototype, 'record').mockImplementation(async function (this: OutputLedger, path, content) {
      await record.call(this, path, content);
      if (path === join(allowed, '対談_L.srt')) await chmod(allowed, 0o500);
    });
    try {
      const err = await writeSubtitleSet(ledger, choose, SET, [allowed], '対談_L.srt').catch((e: unknown) => e);
      expect((err as Error).message).toContain('対談_L.srt');
      expect((err as Error).message).toContain('対談_L_修正一覧.md');
      expect(err).toMatchObject({ code: 'permission_denied' });
    } finally {
      await chmod(allowed, 0o755);
    }
  });
});
