import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { log } from './log.js';
import { isPermissionError, permissionDenied, resolveOutputDir } from './paths.js';

/** 元のファイルの隣に置く、SRT と修正一覧のパス */
export interface OutputPaths {
  readonly dir: string;
  /** 元のファイルの名前から拡張子を外したもの（修正一覧の見出しにも使う） */
  readonly stem: string;
  readonly srt: string;
  readonly report: string;
}

export function outputPaths(sourcePath: string): OutputPaths {
  const dir = dirname(sourcePath);
  const stem = basename(sourcePath, extname(sourcePath));
  return { dir, stem, srt: join(dir, `${stem}.srt`), report: join(dir, `${stem}_修正一覧.md`) };
}

/** 2つ目以降の候補（「名前_2.srt」と「名前_2_修正一覧.md」）。修正一覧の見出しの名前は変えない */
function numbered(p: OutputPaths, n: number): OutputPaths {
  const name = `${p.stem}_${n}`;
  return { ...p, srt: join(p.dir, `${name}.srt`), report: join(p.dir, `${name}_修正一覧.md`) };
}

/**
 * 話者ごとの名前（「名前_L.srt」と「名前_L_修正一覧.md」。2つ目以降は「名前_2_L.srt」など）。
 * 修正一覧の見出しの名前は、番号を付けずに「名前_L」にする
 */
export function speakerOutputPaths(base: OutputPaths, speaker: string, n = 1): OutputPaths {
  const name = n === 1 ? `${base.stem}_${speaker}` : `${base.stem}_${n}_${speaker}`;
  return {
    dir: base.dir, stem: `${base.stem}_${speaker}`, srt: join(base.dir, `${name}.srt`), report: join(base.dir, `${name}_修正一覧.md`),
  };
}

/** 名前の番号の上限（名前_2 から名前_99 まで探す） */
export const MAX_CANDIDATES = 99;

/**
 * 番号 n の名前の組のうち、どのファイルも無いか、このサーバーが書いたまま変わっていない、いちばん小さい n の組を選ぶ。
 * 1つでも人のファイルがあれば、組の全部を次の番号にする（人のファイルを消さず、組の番号をそろえる）
 */
async function chooseNumbered(
  stem: string,
  candidate: (n: number) => readonly OutputPaths[],
  ledger: ReadonlyMap<string, string>,
): Promise<readonly OutputPaths[]> {
  for (let n = 1; n <= MAX_CANDIDATES; n++) {
    const set = candidate(n);
    if (await allFreeOrOurs(set.flatMap((p) => [p.srt, p.report]), ledger)) return set;
  }
  throw new Error(
    `書き出せる名前が見つかりません（${stem}_2 から _${MAX_CANDIDATES} まで使われています）。`
    + '要らなくなった字幕と修正一覧を片付けてから、もう一度 build_srt を呼んでください',
  );
}

async function allFreeOrOurs(paths: readonly string[], ledger: ReadonlyMap<string, string>): Promise<boolean> {
  for (const path of paths) {
    if (!(await isFreeOrOurs(path, ledger))) return false;
  }
  return true;
}

/**
 * 書き出す名前を選ぶ。同じ名前のファイルが無いか、このサーバーが書いたまま変わっていないときだけ、その名前を使う。
 * そうでなければ「名前_2」「名前_3」…と、SRT と修正一覧の2つとも使える名前を探す（人のファイルを消さない）
 */
export async function chooseOutputPaths(base: OutputPaths, ledger: ReadonlyMap<string, string>): Promise<OutputPaths> {
  const [chosen] = await chooseNumbered(base.stem, (n) => [n === 1 ? base : numbered(base, n)], ledger);
  return chosen!;
}

/** 話者ごとの名前を、書く話者の全部のファイルが使える同じ番号で選ぶ（speakers と同じ順に返す） */
export function chooseSpeakerPaths(
  base: OutputPaths,
  speakers: readonly string[],
  ledger: ReadonlyMap<string, string>,
): Promise<readonly OutputPaths[]> {
  return chooseNumbered(base.stem, (n) => speakers.map((s) => speakerOutputPaths(base, s, n)), ledger);
}

/** これより大きいファイルは、記録にあっても自分のものとみなさない（字幕なら大きくても数MB。中身を全部読まないため） */
export const OWN_FILE_MAX_BYTES = 16 * 1024 * 1024;

/** 書こうとした名前に、このサーバーのものではないファイルがあったので、書かなかった */
export class OutputConflict extends Error {
  constructor(readonly path: string) {
    super(`${basename(path)} が、このサーバーの書いたものではない（または書いたあとで直された）ので、書きませんでした`);
    this.name = 'OutputConflict';
  }
}

async function isFreeOrOurs(path: string, ledger: ReadonlyMap<string, string>): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return info === null || isOurs(path, ledger);
}

/** このサーバーが書いたまま変わっていないファイルか。リンク・フォルダー・大きすぎるファイルは違う */
export async function isOurs(path: string, ledger: ReadonlyMap<string, string>): Promise<boolean> {
  const recorded = ledger.get(path);
  if (recorded === undefined) return false;
  const info = await lstat(path).catch(() => null);
  if (info === null || !info.isFile() || info.size > OWN_FILE_MAX_BYTES) return false;
  // 文字列にせずバイトのまま比べる（UTF-8 として読めないバイトが置き換え文字になり、別の中身と一致しないように）
  const bytes = await readFile(path).catch(() => null);
  return bytes !== null && sha256(bytes) === recorded;
}

/** 文字列は UTF-8 のバイトとしてハッシュする（ファイルのバイトと同じ値になる） */
function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const LedgerSchema = z.record(z.string(), z.string());

/** このサーバーが書いたファイルと、その中身のハッシュの記録（ジョブのフォルダーに置く） */
export class OutputLedger {
  constructor(private readonly file: string) {}

  async load(): Promise<Map<string, string>> {
    const text = await readFile(this.file, 'utf8').catch(() => null);
    if (text === null) return new Map();
    try {
      return new Map(Object.entries(LedgerSchema.parse(JSON.parse(text))));
    } catch (e) {
      log.warn(`書き出したファイルの記録を読めないので、空として扱います: ${this.file}`, e);
      return new Map();
    }
  }

  async record(path: string, content: string): Promise<void> {
    const next = new Map(await this.load()).set(path, sha256(content));
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(Object.fromEntries(next), null, 1)}\n`, 'utf8');
      await rename(tmp, this.file);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }
}

export interface Written {
  readonly path: string;
  /** 同じ名前のファイルがあり、置き換えたか */
  readonly replaced: boolean;
}

/**
 * 許可したフォルダーの中にだけ、UTF-8 で書く。人のファイルは上書きしない。
 * - 同じ名前のファイルが無ければ、「無いときだけ作る」開き方で作る。名前を選んだあとで誰かが作っていれば、書かない
 * - あれば、known の記録と中身のハッシュが同じとき（このサーバーが書いたまま）だけ置き換える。
 *   一時ファイルに書き終えてから確かめ、すぐに名前を変える。確かめてから名前を変えるまでのごく短いあいだに
 *   書き換えられたときだけは防げない
 * - リンクやフォルダーは置き換えない
 * 書かなかったときは OutputConflict を投げる
 */
export async function writeOutput(
  path: string,
  content: string,
  allowedDirs: readonly string[],
  known: ReadonlyMap<string, string>,
): Promise<Written> {
  const dir = await resolveOutputDir(dirname(path), allowedDirs);
  const target = join(dir, basename(path));
  try {
    if (await createNew(target, content)) return { path: target, replaced: false };
    await replaceIfOurs(dir, target, content, known);
    return { path: target, replaced: true };
  } catch (e) {
    // 読み取り専用のフォルダーや、macOS が書き込みを止めたとき。内部のエラーにせず、直し方を伝える
    if (isPermissionError(e)) throw permissionDenied(dir, 'write');
    throw e;
  }
}

/**
 * 無いときだけ作って書く。もうあれば false。書いている途中で失敗したら、作ったファイルを消す。
 * 一時ファイルを経ないので、書いているごく短いあいだは中身が途中までのことがある
 * （途中で落ちて残ったファイルは記録に無いので、次は人のファイルとみなし、別の名前に書く）
 */
async function createNew(target: string, content: string): Promise<boolean> {
  const handle = await open(target, 'wx').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') return null;
    throw e;
  });
  if (handle === null) return false;
  let written = false;
  try {
    await handle.writeFile(content, 'utf8');
    written = true;
  } finally {
    await handle.close().catch((e: unknown) => log.warn(`ファイルを閉じられませんでした: ${target}`, e));
    if (!written) await rm(target, { force: true });
  }
  return true;
}

async function replaceIfOurs(dir: string, target: string, content: string, known: ReadonlyMap<string, string>): Promise<void> {
  const tmp = join(dir, `.${basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
    if (!(await isOurs(target, known))) throw new OutputConflict(target);
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
