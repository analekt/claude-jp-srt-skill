import { spawn } from 'node:child_process';
import { open, type FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';

export interface CommandOptions {
  /** 標準出力を書くファイル。省略すると捨てる（MCP の stdout には決して流さない） */
  readonly stdoutPath?: string;
  /**
   * 標準出力を、ファイルに書かずに少しずつ受け取る（stdoutPath とは同時に使えない）。
   * 例外を投げたら子をグループごと止め、結果の stdoutError で知らせる（サーバーは落とさない）
   */
  readonly onStdout?: (chunk: Buffer) => void;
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
  /** onStdout が例外を投げて止めたときの理由（そのときだけある） */
  readonly stdoutError?: string;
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
  if (opts.stdoutPath !== undefined && opts.onStdout !== undefined) {
    throw new Error('runCommand: stdoutPath と onStdout は同時に使えません');
  }
  const notStarted = { exitCode: null, aborted: true, timedOut: false, spawnError: null };
  if (opts.signal.aborted) return notStarted;
  const out: FileHandle | null = opts.stdoutPath ? await open(opts.stdoutPath, 'w') : null;
  const err = await open(opts.stderrPath, 'a');
  try {
    // ファイルを開くあいだに中断されたかもしれない
    if (opts.signal.aborted) return notStarted;
    const stdout = out ? out.fd : opts.onStdout ? 'pipe' : 'ignore';
    return await new Promise<CommandResult>((resolve) => {
      const child = spawn(cmd, [...args], { stdio: ['ignore', stdout, err.fd], detached: true });
      const pid = child.pid;
      let aborted = false;
      let timedOut = false;
      let stdoutError: string | undefined;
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
      if (opts.onStdout && child.stdout) {
        pipeStdout(child.stdout, opts.onStdout, (message) => {
          stdoutError = message;
          stop();
        });
      }
      const done = (exitCode: number | null, spawnError: string | null) => {
        opts.signal.removeEventListener('abort', onAbort);
        clearTimeout(limit);
        clearTimeout(killTimer);
        if (pid !== undefined) liveGroups.delete(pid);
        resolve({ exitCode, aborted, timedOut, spawnError, ...(stdoutError === undefined ? {} : { stdoutError }) });
      };
      child.once('error', (e) => done(null, e.message));
      // close は標準出力を読み終えたあとに来る（onStdout には全部が渡っている）
      child.once('close', (code) => done(code, null));
    });
  } finally {
    await out?.close();
    await err.close();
  }
}

/**
 * 標準出力を少しずつ onStdout に渡す。onStdout が例外を投げたら、それより後は渡さずに読み捨て、onError で知らせる
 * （data の受け手の例外は、捕まえないとサーバーごと落ちる）
 */
function pipeStdout(stream: Readable, onStdout: (chunk: Buffer) => void, onError: (message: string) => void): void {
  let failed = false;
  stream.on('data', (chunk: Buffer) => {
    if (failed) return;
    try {
      onStdout(chunk);
    } catch (e) {
      failed = true;
      onError(e instanceof Error ? e.message : String(e));
    }
  });
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // すでに終わっている
  }
}
