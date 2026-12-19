import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, lstat, mkdir, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  chooseOutputPaths, chooseSpeakerPaths, OutputConflict, OutputLedger, outputPaths, OWN_FILE_MAX_BYTES, speakerOutputPaths,
  writeOutput,
} from '../src/outputs.js';
import { makeTmpDir, removeDir } from './helpers.js';

let root: string;
let allowed: string;

beforeEach(async () => {
  root = await realpath(await makeTmpDir());
  allowed = join(root, 'media');
  await mkdir(allowed, { recursive: true });
});

afterEach(async () => {
  await removeDir(root);
});

describe('outputPaths', () => {
  it('元のファイルの隣に「名前.srt」と「名前_修正一覧.md」を置く', () => {
    expect(outputPaths('/m/対談 第1回.mp4')).toEqual({
      dir: '/m', stem: '対談 第1回', srt: '/m/対談 第1回.srt', report: '/m/対談 第1回_修正一覧.md',
    });
  });

  it('拡張子だけを外す（名前の途中の「.」は残す）', () => {
    expect(outputPaths('/m/talk.v2.final.m4a').stem).toBe('talk.v2.final');
  });
});

describe('writeOutput', () => {
  const NONE: ReadonlyMap<string, string> = new Map();
  const ours = async (path: string, content: string) => {
    const ledger = new OutputLedger(join(root, 'outputs.json'));
    await ledger.record(path, content);
    return ledger.load();
  };

  it('無ければ新しく作り、replaced は false', async () => {
    const path = join(allowed, 'a.srt');
    expect(await writeOutput(path, 'one', [allowed], NONE)).toEqual({ path, replaced: false });
    expect(await readFile(path, 'utf8')).toBe('one');
  });

  it('自分が書いたままのファイルなら置き換え、replaced は true', async () => {
    const path = join(allowed, 'a.srt');
    await writeOutput(path, 'one', [allowed], NONE);
    expect(await writeOutput(path, 'two', [allowed], await ours(path, 'one'))).toEqual({ path, replaced: true });
    expect(await readFile(path, 'utf8')).toBe('two');
  });

  it('名前を選んだあとで他人のファイルが現れたら、上書きせずに OutputConflict', async () => {
    const path = join(allowed, 'a.srt');
    await writeFile(path, '手で書いた字幕');
    const err = await writeOutput(path, 'ours', [allowed], NONE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutputConflict);
    expect(await readFile(path, 'utf8')).toBe('手で書いた字幕');
    expect(await readdir(allowed)).toEqual(['a.srt']);
  });

  it('自分が書いたあとで直されていたら、上書きせずに OutputConflict', async () => {
    const path = join(allowed, 'a.srt');
    await writeOutput(path, 'one', [allowed], NONE);
    const known = await ours(path, 'one');
    await writeFile(path, 'one（手で直した）');
    await expect(writeOutput(path, 'two', [allowed], known)).rejects.toBeInstanceOf(OutputConflict);
    expect(await readFile(path, 'utf8')).toBe('one（手で直した）');
  });

  it('中身はバイトで比べる（UTF-8 として読めないバイトを、置き換え文字と取り違えない）', async () => {
    const path = join(allowed, 'a.srt');
    // 0xFF は UTF-8 として読むと U+FFFD になる
    await writeFile(path, Buffer.from([0x61, 0xff]));
    await expect(writeOutput(path, 'two', [allowed], await ours(path, 'a�'))).rejects.toBeInstanceOf(OutputConflict);
    expect(await readFile(path)).toEqual(Buffer.from([0x61, 0xff]));
  });

  it('大きすぎるファイルは、記録にあっても自分のものとみなさない（全部を読まない）', async () => {
    const path = join(allowed, 'a.srt');
    const big = 'x'.repeat(OWN_FILE_MAX_BYTES + 1);
    await writeFile(path, big);
    await expect(writeOutput(path, 'two', [allowed], await ours(path, big))).rejects.toBeInstanceOf(OutputConflict);
  });

  it('一時ファイルを残さない', async () => {
    const path = join(allowed, 'a.srt');
    await writeOutput(path, 'x', [allowed], NONE);
    await writeOutput(path, 'y', [allowed], await ours(path, 'x'));
    expect(await readdir(allowed)).toEqual(['a.srt']);
  });

  it('許可したフォルダーの外には書かない', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await expect(writeOutput(join(outside, 'a.srt'), 'x', [allowed], NONE)).rejects.toMatchObject({ code: 'path_not_allowed' });
    expect(await readdir(outside)).toEqual([]);
  });

  it('許可したフォルダーの中のリンクが外を指していれば、書かない', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, join(allowed, 'link'));
    await expect(writeOutput(join(allowed, 'link', 'a.srt'), 'x', [allowed], NONE)).rejects.toMatchObject({ code: 'path_not_allowed' });
    expect(await readdir(outside)).toEqual([]);
  });

  it('書き出し先の名前がリンクなら、リンクもリンクの先も変えずに OutputConflict', async () => {
    const outside = join(root, 'secret.txt');
    await writeFile(outside, 'keep');
    const path = join(allowed, 'a.srt');
    await symlink(outside, path);
    await expect(writeOutput(path, 'new', [allowed], await ours(path, 'keep'))).rejects.toBeInstanceOf(OutputConflict);
    expect(await readFile(outside, 'utf8')).toBe('keep');
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
  });

  it('書き込めないフォルダーなら、内部のエラーではなく permission_denied（直し方つき）', async () => {
    const ro = join(allowed, 'ro');
    await mkdir(ro, { recursive: true });
    await chmod(ro, 0o555);
    try {
      const err = await writeOutput(join(ro, 'a.srt'), 'x', [allowed], NONE).catch((e: Error & { code?: string }) => e);
      expect((err as { code?: string }).code).toBe('permission_denied');
      expect((err as Error).message).toContain('書き込');
      expect((err as Error).message).toContain('ファイルとフォルダ');
      expect(await readdir(ro)).toEqual([]);
    } finally {
      await chmod(ro, 0o755);
    }
  });

  it('自分のファイルを置き換えるときに書き込めなくても permission_denied', async () => {
    const ro = join(allowed, 'ro2');
    await mkdir(ro, { recursive: true });
    const path = join(ro, 'a.srt');
    await writeFile(path, 'old');
    const known = await ours(path, 'old');
    await chmod(ro, 0o555);
    try {
      await expect(writeOutput(path, 'new', [allowed], known)).rejects.toMatchObject({ code: 'permission_denied' });
      expect(await readFile(path, 'utf8')).toBe('old');
    } finally {
      await chmod(ro, 0o755);
    }
  });

  it('フォルダーが無ければ file_not_found', async () => {
    await expect(writeOutput(join(allowed, 'none', 'a.srt'), 'x', [allowed], NONE)).rejects.toMatchObject({ code: 'file_not_found' });
  });
});

describe('chooseOutputPaths と OutputLedger（自分で書いたファイルだけを置き換える）', () => {
  const base = () => outputPaths(join(allowed, '対談.wav'));

  it('何も無ければ、元の名前のまま', async () => {
    expect(await chooseOutputPaths(base(), new Map())).toEqual(base());
  });

  it('同じ名前のファイルが自分のものでなければ、「名前_2」にする', async () => {
    await writeFile(join(allowed, '対談.srt'), '手で直した字幕');
    const chosen = await chooseOutputPaths(base(), new Map());
    expect(chosen).toEqual({
      dir: allowed, stem: '対談', srt: join(allowed, '対談_2.srt'), report: join(allowed, '対談_2_修正一覧.md'),
    });
  });

  it('修正一覧だけが自分のものでなくても、2つとも「名前_2」にそろえる', async () => {
    await writeFile(join(allowed, '対談_修正一覧.md'), 'メモ');
    expect((await chooseOutputPaths(base(), new Map())).srt).toBe(join(allowed, '対談_2.srt'));
  });

  it('自分が書いたままのファイルなら、元の名前で置き換える', async () => {
    const ledger = new OutputLedger(join(root, 'outputs.json'));
    await writeOutput(base().srt, 'srt', [allowed], new Map());
    await ledger.record(base().srt, 'srt');
    expect(await chooseOutputPaths(base(), await ledger.load())).toEqual(base());
  });

  it('自分が書いたあとで書き換えられていたら、置き換えない', async () => {
    const ledger = new OutputLedger(join(root, 'outputs.json'));
    await writeOutput(base().srt, 'srt', [allowed], new Map());
    await ledger.record(base().srt, 'srt');
    await writeFile(base().srt, 'srt（あとで手で直した）');
    expect((await chooseOutputPaths(base(), await ledger.load())).srt).toBe(join(allowed, '対談_2.srt'));
  });

  it('記録が壊れていたら空として扱う（置き換えない側に倒す）', async () => {
    const file = join(root, 'outputs.json');
    await writeFile(file, '{壊れた');
    expect(await new OutputLedger(file).load()).toEqual(new Map());
  });
});

describe('話者ごとの名前（speakerOutputPaths・chooseSpeakerPaths）', () => {
  const base = () => outputPaths(join(allowed, '対談.wav'));

  it('「名前_L.srt」と「名前_L_修正一覧.md」。修正一覧の見出しの名前は「名前_L」', () => {
    expect(speakerOutputPaths(base(), 'L')).toEqual({
      dir: allowed, stem: '対談_L', srt: join(allowed, '対談_L.srt'), report: join(allowed, '対談_L_修正一覧.md'),
    });
  });

  it('2つ目以降は「名前_2_R.srt」。見出しの名前は番号を付けない', () => {
    expect(speakerOutputPaths(base(), 'R', 2)).toEqual({
      dir: allowed, stem: '対談_R', srt: join(allowed, '対談_2_R.srt'), report: join(allowed, '対談_2_R_修正一覧.md'),
    });
  });

  it('何も無ければ、番号を付けない', async () => {
    expect(await chooseSpeakerPaths(base(), ['L', 'R'], new Map())).toEqual([
      speakerOutputPaths(base(), 'L'), speakerOutputPaths(base(), 'R'),
    ]);
  });

  it('1つでも人のファイルがあれば、全部のファイルを同じ番号にそろえる', async () => {
    await writeFile(join(allowed, '対談_R_修正一覧.md'), 'メモ');
    expect(await chooseSpeakerPaths(base(), ['L', 'R'], new Map())).toEqual([
      speakerOutputPaths(base(), 'L', 2), speakerOutputPaths(base(), 'R', 2),
    ]);
  });

  it('書く話者だけを見る（書かない側の名前に人のファイルがあっても番号を変えない）', async () => {
    await writeFile(join(allowed, '対談_R.srt'), '人の字幕');
    expect(await chooseSpeakerPaths(base(), ['L'], new Map())).toEqual([speakerOutputPaths(base(), 'L')]);
  });

  it('使える番号が無ければ、片付けるよう伝える', async () => {
    const taken = Array.from({ length: 99 }, (_, i) => speakerOutputPaths(base(), 'L', i + 1).srt);
    await Promise.all(taken.map((p) => writeFile(p, 'x')));
    await expect(chooseSpeakerPaths(base(), ['L'], new Map())).rejects.toThrow(/片付けて/);
  });
});
