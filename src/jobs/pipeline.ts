import { randomBytes } from 'node:crypto';
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { locateBinary, type Config } from '../config.js';
import { describeError } from '../errors.js';
import { inputArgs } from '../media.js';
import { resolveInputPath } from '../paths.js';
import type { JobError, JobRecord, Phase } from './record.js';
import { runCommand, type CommandResult } from './runCommand.js';
import type { JobPaths } from './store.js';

export type PipelineOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly aborted: true }
  | { readonly ok: false; readonly aborted: false; readonly error: JobError };

export interface PhaseTimeouts {
  readonly convertMs: number;
  readonly transcribeMs: number;
}

export interface PipelineDeps {
  readonly config: Pick<Config, 'ffmpegPath' | 'binDirs' | 'cliPath' | 'modelDir' | 'allowedDirs'>;
  readonly signal: AbortSignal;
  readonly onPhase: (phase: Phase) => Promise<void>;
  /** 子プロセスを起動した直後に呼ぶ（記録に残し、強制終了のあとで止められるようにする） */
  readonly onChild: (pid: number) => Promise<void>;
  readonly timeouts?: PhaseTimeouts;
}

const STDERR_TAIL_BYTES = 2_000;

/**
 * 段階ごとの時間切れ。実測は約11倍速（373秒の音声を34秒）なので、
 * 文字起こしは 300秒＋音声の半分（実測の約5倍の余裕）、変換は 60秒＋音声の1/20。
 * 300秒は、ダウンロードした直後のモデルを Core ML が初めて読み込む時間の分（2026-12-16 の実測で約60秒。遅い Mac の分も見る）
 */
export function phaseTimeouts(durationSec: number): PhaseTimeouts {
  return {
    convertMs: Math.round((60 + durationSec / 20) * 1000),
    transcribeMs: Math.round((300 + durationSec * 0.5) * 1000),
  };
}

/** fluidaudiocli に渡す引数（README の「文字起こしの設定」：モデル2.0、日本語、逐語、単語の時刻付き） */
export function cliArgs(audio: string, modelDir: string): string[] {
  return [
    'cohere-transcribe', audio,
    '--model', '2.0',
    '--model-dir', modelDir,
    '--language', 'ja',
    '--transcript-mode', 'verbatim',
    '--timestamps',
  ];
}

/** 元の音声・動画 → 16kHz モノラル wav → fluidaudiocli → cohere_raw.txt */
export async function runPipeline(rec: JobRecord, paths: JobPaths, deps: PipelineDeps): Promise<PipelineOutcome> {
  // 試みごとに別の一時ファイルにする。前のサーバーが残した子が書き続けていても混ざらない
  const tag = `${process.pid}-${rec.attempt}-${randomBytes(3).toString('hex')}`;
  const audioPart = `${paths.audio}.${tag}.part`;
  const rawPart = `${paths.raw}.${tag}.part`;
  const limits = deps.timeouts ?? phaseTimeouts(rec.media.durationSec);
  await writeFile(paths.log, '');
  try {
    const changed = await sourceProblem(rec, deps.config.allowedDirs);
    if (changed !== null) return failure({ message: changed, exitCode: null }, paths.log);

    await deps.onPhase('convert');
    const conv = await runCommand(locateBinary(deps.config.ffmpegPath, deps.config.binDirs), [
      '-nostdin', '-v', 'error', '-y', ...inputArgs(rec.sourcePath),
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', audioPart,
    ], { stderrPath: paths.log, signal: deps.signal, timeoutMs: limits.convertMs, onSpawn: deps.onChild });
    const convFailure = await checkResult(conv, 'ffmpeg で音声を wav にできませんでした', limits.convertMs, paths.log);
    if (convFailure) return convFailure;
    await rename(audioPart, paths.audio);

    await deps.onPhase('transcribe');
    const asr = await runCommand(deps.config.cliPath, cliArgs(paths.audio, deps.config.modelDir), {
      stdoutPath: rawPart, stderrPath: paths.log, signal: deps.signal, timeoutMs: limits.transcribeMs, onSpawn: deps.onChild,
    });
    const asrFailure = await checkResult(asr, 'fluidaudiocli（Cohere Transcribe）の文字起こしが止まりました', limits.transcribeMs, paths.log);
    if (asrFailure) return asrFailure;
    if (!(await hasText(rawPart))) {
      return failure({ message: '文字起こしの結果が空でした（音声に話し声が入っているか確かめてください）', exitCode: 0 }, paths.log);
    }
    await rename(rawPart, paths.raw);
    return { ok: true };
  } finally {
    await rm(audioPart, { force: true });
    await rm(rawPart, { force: true });
    await rm(paths.audio, { force: true });
  }
}

/**
 * 受付から処理までのあいだに、ファイルが許可フォルダの外を指すようになったり、
 * 書き出し直されたりしていないかを確かめる。問題があればその説明を返す
 */
async function sourceProblem(rec: JobRecord, allowedDirs: readonly string[]): Promise<string | null> {
  let real: string;
  try {
    real = await resolveInputPath(rec.sourcePath, allowedDirs);
  } catch (e) {
    return `受付のあとでファイルを読めなくなりました: ${describeError(e)}`;
  }
  if (real !== rec.sourcePath) {
    return `受付のあとでファイルの場所が変わりました（${real}）。transcribe_start からやり直してください`;
  }
  const info = await stat(real);
  const sizeChanged = rec.sourceSize !== null && info.size !== rec.sourceSize;
  const timeChanged = rec.sourceMtimeMs !== null && info.mtimeMs !== rec.sourceMtimeMs;
  if (sizeChanged || timeChanged) {
    return '受付のあとでファイルが書き換えられました。transcribe_start からやり直してください';
  }
  return null;
}

async function checkResult(
  result: CommandResult, what: string, limitMs: number, logPath: string,
): Promise<PipelineOutcome | null> {
  if (result.aborted) return { ok: false, aborted: true };
  if (result.timedOut) {
    return failure({ message: `${what}（${limitText(limitMs)}たっても終わらないので止めました）`, exitCode: null }, logPath);
  }
  if (result.spawnError !== null) {
    return failure({ message: `${what}（起動できません: ${result.spawnError}）`, exitCode: null }, logPath);
  }
  if (result.exitCode !== 0) {
    return failure({ message: `${what}（終了コード ${result.exitCode}）`, exitCode: result.exitCode }, logPath);
  }
  return null;
}

function limitText(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}秒` : `${Math.round(ms / 60_000)}分`;
}

async function failure(e: { message: string; exitCode: number | null }, logPath: string): Promise<PipelineOutcome> {
  return { ok: false, aborted: false, error: { ...e, stderrTail: await readTail(logPath, STDERR_TAIL_BYTES) } };
}

async function hasText(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  if (info === null || info.size === 0) return false;
  const text = await readFile(path, 'utf8');
  return text.trim().length > 0;
}

/** ログの最後の部分（失敗の理由を Claude に見せるため） */
export async function readTail(path: string, bytes: number): Promise<string> {
  const handle = await open(path, 'r').catch(() => null);
  if (handle === null) return '';
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    return buf.toString('utf8').replace(/^[^\n]*�[^\n]*\n?/, '').trim();
  } finally {
    await handle.close();
  }
}
