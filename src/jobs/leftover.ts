import { execFile } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { log } from '../log.js';
import { isProcessAlive } from './lock.js';

const run = promisify(execFile);
const TERM_WAIT_MS = 3_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 50;

/** none＝止めるものが無い、stopped＝止めた、stuck＝止めようとしたが、まだ動いている */
export type LeftoverResult = 'none' | 'stopped' | 'stuck';

/**
 * 強制終了したサーバーが残した ffmpeg・fluidaudiocli を止める。
 * 番号が別のプロセスに使い回されていても止めないよう、
 * コマンドラインにそのジョブのフォルダが入っているときだけ止める。止まるまで待ってから返す。
 */
export async function killLeftover(pid: number | null, jobDir: string): Promise<LeftoverResult> {
  if (pid === null || !isProcessAlive(pid)) return 'none';
  const command = await commandLine(pid);
  if (command === null || !command.includes(jobDir)) return 'none';

  log.warn(`前のサーバーが残した処理を止めます（pid ${pid}）: ${command.slice(0, 200)}`);
  signalGroup(pid, 'SIGTERM');
  if (await waitUntilGone(pid, TERM_WAIT_MS)) return 'stopped';
  signalGroup(pid, 'SIGKILL');
  if (await waitUntilGone(pid, KILL_WAIT_MS)) return 'stopped';
  log.error(`前のサーバーが残した処理を止められませんでした（pid ${pid}）`);
  return 'stuck';
}

/**
 * ジョブのフォルダ（jobsRoot の下）で動いている、programs のどれかのプロセスを探して止める。
 * 記録に残す前に強制終了されたサーバーの子も、これで見つかる。
 * 呼ぶのは、ロックを持っていてまだ子を起こしていない、つまり正当に動いている子がいないと分かっているときだけ。
 * すべて止まった（または何も無かった）ら true。ps が動かなければ例外
 */
export async function stopLeftoversUnder(jobsRoot: string, programs: readonly string[]): Promise<boolean> {
  const { stdout } = await run('/bin/ps', ['-ww', '-A', '-o', 'pid=,command='], {
    env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const marker = `${jobsRoot}/`;
  const pids = stdout.split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .filter((m) => m[2]?.includes(marker) && programs.some((p) => startsWithProgram(m[2] ?? '', p)))
    .map((m) => Number(m[1]))
    .filter((pid) => pid !== process.pid);
  const results = await Promise.all(pids.map((pid) => killLeftover(pid, marker)));
  return results.every((r) => r !== 'stuck');
}

/** シェルスクリプトとして動いているときの、コマンドラインの頭（#! で起動すると、シェルが先頭に来る） */
const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh'];

/**
 * コマンドラインが、そのプログラムの起動そのものか（引数に名前が出てくるだけのもの、
 * たとえばログを開いたエディタやスクリプトは含めない）
 */
function startsWithProgram(command: string, program: string): boolean {
  return command.startsWith(`${program} `) || SHELLS.some((sh) => command.startsWith(`${sh} ${program} `));
}

/** 書きかけの一時ファイル（*.part）を消す */
export async function removeStaleParts(jobDir: string): Promise<void> {
  const names = await readdir(jobDir).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => n.endsWith('.part')).map((n) => rm(join(jobDir, n), { force: true })));
}

async function commandLine(pid: number): Promise<string | null> {
  try {
    const { stdout } = await run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
      timeout: 5_000,
    });
    const text = stdout.trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // すでに終わっている
    }
  }
}

async function waitUntilGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return !isProcessAlive(pid);
}
