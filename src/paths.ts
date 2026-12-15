import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { SrtError } from './errors.js';
import { EXTENSION_NAME, isExtension } from './launcher.js';

export const SUPPORTED_EXTENSIONS: readonly string[] = ['.mp3', '.mp4', '.m4a', '.wav'];

/**
 * Claude から受け取ったパスを確かめ、実体のパスを返す。
 * 1. 絶対パスであること
 * 2. 字面の上で、許可したフォルダの中にあること（外のファイルは、あるかどうかも答えない）
 * 3. 存在すること
 * 4. シンボリックリンクをたどった実体も、許可したフォルダの中にあること
 * 5. 対応する拡張子の、普通のファイルであること
 * 6. 読めること（macOS がデスクトップ・書類・外付けのドライブなどを守っていて、許可が無いと読めない）
 */
export async function resolveInputPath(input: string, allowedDirs: readonly string[]): Promise<string> {
  if (!isAbsolute(input)) {
    throw new SrtError('path_not_allowed', `絶対パスで指定してください: ${input}`);
  }
  const roots = await allowedRoots(allowedDirs);
  const lexical = resolve(input);
  const canonical = await canonicalize(lexical);
  if (!roots.some((root) => isInside(lexical, root) || isInside(canonical, root))) {
    throw await notAllowed(input, dirname(lexical), allowedDirs);
  }

  const real = await realpath(lexical).catch((e: unknown) => {
    if (isPermissionError(e)) throw permissionDenied(input);
    return null;
  });
  if (real === null) {
    throw new SrtError('file_not_found', `ファイルが見つかりません: ${input}`);
  }
  if (!roots.some((root) => isInside(real, root))) {
    // リンクの先が許可の外にある。加えるべきなのは、リンクではなく実体のあるフォルダ
    throw await notAllowed(input, dirname(real), allowedDirs);
  }

  const info = await stat(real);
  if (!info.isFile()) {
    throw new SrtError('unsupported_format', `ファイルではありません: ${input}`);
  }
  if (!SUPPORTED_EXTENSIONS.includes(extname(real).toLowerCase())) {
    throw new SrtError(
      'unsupported_format',
      `対応していない形式です（${extname(real) || '拡張子なし'}）。mp3・mp4・m4a・wav を指定してください`,
    );
  }
  await assertReadable(real, input);
  return real;
}

/**
 * 開けるか確かめる。macOS が初めての場所を守っているときは、ここで確認の画面が出て、答えるまで待つ。
 * 「許可しない」なら EPERM になるので、ffprobe の分かりにくい失敗になる前に、許可のしかたを伝える
 */
async function assertReadable(real: string, input: string): Promise<void> {
  try {
    const handle = await open(real, 'r');
    await handle.close();
  } catch (e) {
    if (isPermissionError(e)) throw permissionDenied(input);
    throw e;
  }
}

export function isPermissionError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

/**
 * macOS が読み書きを止めたときのエラー。read は元のファイル、write は書き出し先のフォルダー。
 * 項目名は、システム設定 → ファイルとフォルダ の日本語の表示（「デスクトップ」「書類」「ダウンロード」…）に合わせる
 */
export function permissionDenied(path: string, mode: 'read' | 'write' = 'read'): SrtError {
  const app = isExtension() ? 'Claude' : 'cohere-srt を起動したアプリ（ターミナル・VS Code・Claude Desktop など）';
  const what = mode === 'read'
    ? { head: `macOS がこのファイルを読むのを許していません: ${path}。`, tail: '読めなければ', perm: 'ファイルの読み取りの権限' }
    : { head: `macOS がこのフォルダに書き込むのを許していません: ${path}。`, tail: '書き込めなければ', perm: 'フォルダの書き込みの権限' };
  return new SrtError(
    'permission_denied',
    what.head
      + `システム設定 → プライバシーとセキュリティ → ファイルとフォルダ で、${app}の、ファイルのある場所`
      + '（「デスクトップ」「書類」「ダウンロード」、外付けのドライブなら「リムーバブルボリューム」、'
      + 'ネットワークのドライブなら「ネットワークボリューム」）をオンにしてください。確認の画面で「許可しない」を押した場合も、ここで直せます。'
      + `オンにしたあとは、アプリを開き直すまで反映されないことがあります。それでも${what.tail}、Finder の「情報を見る」で${what.perm}を確かめてください`,
  );
}

/**
 * 書き出し先のフォルダーを確かめ、実体のパスを返す。書く直前に呼ぶ
 * （受付のあとで設定やフォルダーが変わっていても、許可したフォルダーの外には書かない）
 */
export async function resolveOutputDir(dir: string, allowedDirs: readonly string[]): Promise<string> {
  const real = await realpath(dir).catch((e: unknown) => {
    if (isPermissionError(e)) throw permissionDenied(dir, 'write');
    return null;
  });
  if (real === null) {
    throw new SrtError('file_not_found', `書き出し先のフォルダが見つかりません: ${dir}`);
  }
  const roots = await allowedRoots(allowedDirs);
  if (!roots.some((root) => isInside(real, root))) {
    throw await notAllowed(dir, dir, allowedDirs);
  }
  if (!(await stat(real)).isDirectory()) {
    throw new SrtError('file_not_found', `書き出し先がフォルダではありません: ${dir}`);
  }
  return real;
}

/** 許可したフォルダを、書かれたままの形と実体の形の両方で返す（/tmp と /private/tmp など） */
async function allowedRoots(dirs: readonly string[]): Promise<string[]> {
  const pairs = await Promise.all(
    dirs.map(async (dir) => {
      const real = await realpath(dir).catch(() => null);
      return real === null ? [] : [resolve(dir), real];
    }),
  );
  return [...new Set(pairs.flat())];
}

/**
 * 存在する一番近い先祖のフォルダを実体に直し、残りをつなげる。
 * ファイルが無くても使えるので、外のファイルの有無を答えずに済む。
 */
async function canonicalize(path: string): Promise<string> {
  const tail: string[] = [];
  let current = path;
  for (;;) {
    const real = await realpath(current).catch(() => null);
    if (real !== null) return tail.length === 0 ? real : join(real, ...tail);
    const parent = dirname(current);
    if (parent === current) return path;
    tail.unshift(basename(current));
    current = parent;
  }
}

function isInside(path: string, root: string): boolean {
  const base = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(base);
}

export { LAUNCHER_ENV } from './launcher.js';

/**
 * 許可の外のときのエラー。拡張から起動されたときは拡張の設定画面を、
 * そうでなければ（Claude Code など）起動の引数と環境変数を、直し方として書く
 */
async function notAllowed(input: string, folder: string, allowedDirs: readonly string[]): Promise<SrtError> {
  const fix = isExtension()
    ? `Claude の設定 → 拡張機能 → ${EXTENSION_NAME} の設定で、「どこのファイルでも扱う」をオンにするか、`
      + `このフォルダ（${folder}）かその上のフォルダを加えてください。`
    : `cohere-srt を起動するときの引数か環境変数 COHERE_SRT_ALLOWED_DIRS に、このフォルダ（${folder}）かその上のフォルダを加えて、`
      + `起動し直してください（どこのファイルでも扱うなら / を加えます）。`;
  return new SrtError(
    'path_not_allowed',
    `許可したフォルダの外にあります: ${input}。${fix}いま許可しているフォルダ: ${await describeAllowed(allowedDirs)}`,
  );
}

/** 許可したフォルダの一覧。見つからないもの（外したドライブなど）は判定に使われないので、そう書き添える */
async function describeAllowed(dirs: readonly string[]): Promise<string> {
  if (dirs.length === 0) return '（まだありません）';
  const shown = await Promise.all(
    dirs.map(async (dir) => ((await realpath(dir).catch(() => null)) === null ? `${dir}（見つかりません）` : dir)),
  );
  return shown.join('、');
}
