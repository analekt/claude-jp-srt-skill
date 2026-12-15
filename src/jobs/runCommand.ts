import { spawn } from 'node:child_process';
import { open, type FileHandle } from 'node:fs/promises';

export interface CommandOptions {
  /** 標準出力を書くファイル。省略すると捨てる（MCP の stdout には決して流さない） */
  readonly stdoutPath?: string;
  /** 標準エラーを書き足すファイル */
  readonly stderrPath: string;
  readonly signal: AbortSignal;
  /** これを過ぎたら止める（固まった子で Mac 全体の文字起こしが止まらないように） */
  readonly timeoutMs?: number;
  /** 起動した直後に、子のプロセス番号を知らせる */
  readonly onSpawn?: (pid: number) => void | Promise<void>;
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly aborted: boolean;
  readonly timedOut: boolean;
  /** 起動できなかったときの理由（プログラムが無いなど） */
  readonly spawnError: string | null;
}

const KILL_GRACE_MS = 3_000;

/** 動いている子のプロセスグループ。サーバーが落ちるときにまとめて止める */
const liveGroups = new Set<number>();

/** 動いている子をすべて止める（process.on('exit') から呼ぶので同期で動く） */
export function killAllChildren(): void {
  for (const pid of liveGroups) signalGroup(pid, 'SIGKILL');
}

/**
 * 子プロセスを、自分のプロセスグループで動かす。
 * 中断・時間切れのときはグループごと止めるので、子が起こした孫も残らない。
 */
export async function runCommand(cmd: string, args: readonly string[], opts: CommandOptions): Promise<CommandResult> {
  const notStarted = { exitCode: null, aborted: true, timedOut: false, spawnError: null };
  if (opts.signal.aborted) return notStarted;
  const out: FileHandle | null = opts.stdoutPath ? await open(opts.stdoutPath, 'w') : null;
  const err = await open(opts.stderrPath, 'a');
  try {
    // ファイルを開くあいだに中断されたかもしれない
    if (opts.signal.aborted) return notStarted;
    return await new Promise<CommandResult>((resolve) => {
      const child = spawn(cmd, [...args], { stdio: ['ignore', out ? out.fd : 'ignore', err.fd], detached: true });
      const pid = child.pid;
      let aborted = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | undefined;
      const stop = () => {
        signalGroup(pid, 'SIGTERM');
        killTimer ??= setTimeout(() => signalGroup(pid, 'SIGKILL'), KILL_GRACE_MS);
      };
      const onAbort = () => {
        aborted = true;
        stop();
      };
      const limit = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutMs);
      opts.signal.addEventListener('abort', onAbort, { once: true });
      if (pid !== undefined) {
        liveGroups.add(pid);
        void Promise.resolve(opts.onSpawn?.(pid)).catch(() => undefined);
      }
      const done = (exitCode: number | null, spawnError: string | null) => {
        opts.signal.removeEventListener('abort', onAbort);
        clearTimeout(limit);
        clearTimeout(killTimer);
        if (pid !== undefined) liveGroups.delete(pid);
        resolve({ exitCode, aborted, timedOut, spawnError });
      };
      child.once('error', (e) => done(null, e.message));
      child.once('close', (code) => done(code, null));
    });
  } finally {
    await out?.close();
    await err.close();
  }
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // すでに終わっている
  }
}
