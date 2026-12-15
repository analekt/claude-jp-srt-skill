import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { log } from '../log.js';

const run = promisify(execFile);

/** プロセス番号と起動時刻の組。番号が別のプロセスに使い回されても取り違えない */
export const ProcessIdentitySchema = z.object({ pid: z.number().int().positive(), started: z.string().min(1) });
export type ProcessIdentity = z.infer<typeof ProcessIdentitySchema>;

/**
 * プロセスの起動時刻（ps の lstart）。そのプロセスが無ければ null。
 * 言語と時間帯を固定して、いつ聞いても同じ文字列になるようにする。
 * ps 自体が動かない・時間切れなど、有る無しを確かめられないときは例外にする（「無い」と取り違えない）
 */
export async function processStarted(pid: number, psPath = '/bin/ps'): Promise<string | null> {
  try {
    const { stdout } = await run(psPath, ['-o', 'lstart=', '-p', String(pid)], {
      env: { LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin:/bin' },
      timeout: 5_000,
    });
    const started = stdout.trim();
    return started.length > 0 ? started : null;
  } catch (e) {
    // ps は、指定した番号のプロセスが無いと、何も出さずに終了コード 1 で終わる
    const { code, stdout } = e as { code?: unknown; stdout?: string };
    if (code === 1 && (stdout ?? '').trim() === '') return null;
    throw e;
  }
}

/**
 * 動いている cohere-srt サーバーの名簿（servers/<pid>.json）。
 * ジョブの記録やロックには pid だけを書き、生きているかはこの名簿の起動時刻と照らして決める。
 * 再起動やクラッシュのあとで同じ番号を別のプロセスが使っていても、生きているとみなさない。
 */
export class ServerRegistry {
  constructor(
    private readonly dir: string,
    private readonly startedOf: (pid: number) => Promise<string | null> = processStarted,
  ) {}

  async register(pid: number): Promise<ProcessIdentity> {
    const started = await this.startedOf(pid);
    if (started === null) throw new Error(`プロセス ${pid} の起動時刻を読めません`);
    const identity = { pid, started };
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.file(pid)}.tmp`;
    await writeFile(tmp, JSON.stringify(identity), 'utf8');
    await rename(tmp, this.file(pid));
    return identity;
  }

  async unregister(pid: number): Promise<void> {
    await rm(this.file(pid), { force: true });
  }

  /**
   * 名簿にあり、起動時刻も同じなら生きている。
   * 確かめられないとき（ps の失敗）は生きているとみなす：死んだと取り違えると、動いているサーバーの
   * ロックやジョブを奪ってしまう。生きているとみなすだけなら、次の確認まで待つだけで済む
   */
  async isAlive(pid: number): Promise<boolean> {
    try {
      const saved = await this.readEntry(pid);
      if (saved === null) return false;
      return (await this.startedOf(pid)) === saved.started;
    } catch (e) {
      log.warn(`サーバー ${pid} が動いているか確かめられないので、動いているとみなします`, e);
      return true;
    }
  }

  /** 終わったサーバーの項目を消す（起動のたびに呼ぶ）。消した数を返す */
  async prune(): Promise<number> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const pids = names.map((n) => /^(\d+)\.json$/.exec(n)?.[1]).filter((p): p is string => p !== undefined).map(Number);
    const gone = await Promise.all(pids.map(async (pid) => ((await this.isAlive(pid)) ? null : pid)));
    const stale = gone.filter((p): p is number => p !== null);
    await Promise.all(stale.map((pid) => rm(this.file(pid), { force: true })));
    return stale.length;
  }

  /** 無い・壊れていれば null。読めないとき（ENOENT 以外）は例外（「無い」と取り違えない） */
  private async readEntry(pid: number): Promise<ProcessIdentity | null> {
    let text: string;
    try {
      text = await readFile(this.file(pid), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    try {
      const parsed = ProcessIdentitySchema.safeParse(JSON.parse(text));
      return parsed.success && parsed.data.pid === pid ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private file(pid: number): string {
    return join(this.dir, `${pid}.json`);
  }
}
