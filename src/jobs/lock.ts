import { open, readFile, rm, stat } from 'node:fs/promises';

/**
 * 文字起こしを1台につき1件にするためのロックファイル。
 * Claude Desktop と Claude Code がそれぞれサーバーを起動しても、同時に走らない。
 * 中身は持ち主のプロセス番号。持ち主が死んでいれば、次のサーバーが引き継ぐ。
 * 持ち主が生きているか確かめられないとき（読めない・ps の失敗）は、生きているとみなす：
 * 取り違えて引き継ぐと2本同時に動くが、生きているとみなすだけなら次の確認まで待つだけで済む。
 */
export interface LockOptions {
  /** 持ち主が生きているか。サーバーでは名簿（起動時刻つき）で判定する */
  readonly isAlive?: (pid: number) => Promise<boolean>;
}

/** ファイルに書いてある持ち主。none＝ファイルが無い、junk＝中身が番号でない（作った直後で空など） */
type Holder =
  | { readonly kind: 'none' }
  | { readonly kind: 'pid'; readonly pid: number }
  | { readonly kind: 'junk' };

/** 中身が読めないロックは、作られた直後でまだ書かれていないだけかもしれない */
const UNREADABLE_GRACE_MS = 5_000;
/** 中身が読めない見張りファイルは、この時間より古ければ、作った直後に止まったものとみなす */
const UNREADABLE_GUARD_MS = 60_000;
const RELEASE_RETRY_MS = 100;

export async function tryAcquireLock(file: string, pid: number, options: LockOptions = {}): Promise<boolean> {
  const isAlive = options.isAlive ?? (async (p: number) => isProcessAlive(p));
  if (await create(file, pid)) return true;
  if (!(await isStale(file, pid, isAlive, UNREADABLE_GRACE_MS))) return false;

  // 古いロックの片付けは、見張りファイルを作れた1台だけが行う
  const guard = `${file}.guard`;
  if (!(await takeGuard(guard, pid, isAlive))) return false;
  try {
    // 見張りを取るまでに、ほかのサーバーが先に引き継いだかもしれないので確かめ直す
    if (!(await isStale(file, pid, isAlive, UNREADABLE_GRACE_MS))) return await create(file, pid);
    // 見張りが、死んだと見なされたほかのサーバーに消されて入れ替わっていたら、手を引く
    if (!(await holds(guard, pid))) return false;
    await rm(file, { force: true });
    return await create(file, pid);
  } finally {
    // 自分の見張りだけを消す（入れ替わったあとの、ほかのサーバーの見張りは消さない）
    if (await holds(guard, pid)) await rm(guard, { force: true });
  }
}

/** 取ったあとにしか呼ばない。読めなくても自分のロックとみなして消す（残すと Mac 全体の文字起こしが止まる） */
export async function releaseLock(file: string, pid: number): Promise<void> {
  const holder = await readHolder(file).catch(async () => {
    await new Promise((r) => setTimeout(r, RELEASE_RETRY_MS));
    return readHolder(file).catch((): Holder => ({ kind: 'pid', pid }));
  });
  if (holder.kind === 'pid' && holder.pid === pid) {
    await rm(file, { force: true });
  }
}

/**
 * 起動したとき、まだ何のロックも取っていないうちに呼ぶ。自分の番号が書いてあるロックと見張りは、
 * 同じ番号だった前のプロセスの残りなので消す。残すと、ほかのサーバーは「生きている持ち主」とみなして待ち続ける
 * （名簿は番号と起動時刻で見分けるので、番号を使い回したこのプロセスを生きていると答える）
 */
export async function clearOwnLeftovers(files: readonly string[], pid: number): Promise<void> {
  for (const file of files) {
    const guard = `${file}.guard`;
    if (await holds(guard, pid)) await rm(guard, { force: true });
    if (!(await holds(file, pid))) continue;
    // 片付けは見張りを取ってから（ほかのサーバーが見張りを持っていれば、いま引き継いでいる最中なので任せる）
    if (!(await create(guard, pid))) continue;
    try {
      if (await holds(file, pid)) await rm(file, { force: true });
    } finally {
      if (await holds(guard, pid)) await rm(guard, { force: true });
    }
  }
}

/** pid の番号のプロセスがあるか（番号の使い回しまでは見分けない。名簿の判定の下ごしらえに使う） */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function takeGuard(guard: string, pid: number, isAlive: (pid: number) => Promise<boolean>): Promise<boolean> {
  if (await create(guard, pid)) return true;
  if (!(await isStale(guard, pid, isAlive, UNREADABLE_GUARD_MS))) return false;
  await rm(guard, { force: true });
  return create(guard, pid);
}

/**
 * 持ち主のいないファイルか。ロックも見張りも、自分が持っているときには取りにいかないので、
 * 自分の番号が書いてあれば、同じ番号だった前のプロセス（再起動・強制終了の前）の残り。
 * 読めない・確かめられないときは false（生きているとみなす）
 */
async function isStale(
  file: string, pid: number, isAlive: (pid: number) => Promise<boolean>, unreadableMs: number,
): Promise<boolean> {
  try {
    const holder = await readHolder(file);
    if (holder.kind === 'none') return false;
    if (holder.kind === 'pid') return holder.pid === pid || !(await isAlive(holder.pid));
    return (await ageMs(file)) >= unreadableMs;
  } catch {
    return false;
  }
}

async function holds(file: string, pid: number): Promise<boolean> {
  const holder = await readHolder(file).catch((): Holder => ({ kind: 'junk' }));
  return holder.kind === 'pid' && holder.pid === pid;
}

async function create(file: string, pid: number): Promise<boolean> {
  try {
    const handle = await open(file, 'wx');
    try {
      await handle.writeFile(`${pid}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

/** 無ければ none。読めないとき（ENOENT 以外）は例外にする（「無い」と取り違えない） */
async function readHolder(file: string): Promise<Holder> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
    throw e;
  }
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? { kind: 'pid', pid } : { kind: 'junk' };
}

/** ファイルの古さ。消えていれば 0（古くない）。stat の失敗は例外 */
async function ageMs(file: string): Promise<number> {
  try {
    return Date.now() - (await stat(file)).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
}
