import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { audioDurationOf, audioStreamArgs, inputArgs, type MediaInfo } from '../media.js';
import type { Side } from './split.js';
import {
  classify, concatFrames, framesOf, INSPECT_SETTINGS, metrics, silentSides, windowPlan,
  type FrameLevels, type ReadWindow, type StereoMetrics, type StereoVerdict,
} from './inspectMetrics.js';

const run = promisify(execFile);
/** 1つの区間を読む時間切れ（20秒の区間は、ふつう0.1秒ほどで読める） */
const READ_TIMEOUT_MS = 20_000;
/** 20秒の 16kHz ステレオ（16bit）は 1.28MB（まとめた区間は最長60秒で 3.84MB） */
const MAX_WINDOW_BYTES = 8 * 1024 * 1024;

export interface StereoInspection {
  /** 判定。not_stereo＝左右2チャンネルの音声ではない（モノラル、5.1チャンネルなど） */
  readonly verdict: StereoVerdict | 'not_stereo';
  /** 1本目の音声のチャンネル数（分からなければ null） */
  readonly channels: number | null;
  /** 読んだ区間の数（重なる区間はまとめて1つ。ステレオでなければ読まないので 0） */
  readonly windows: number;
  readonly metrics: StereoMetrics | null;
  /** 話し声の無い側（one_side_silent のとき。無音か、ほぼ一定の雑音だけの側） */
  readonly silentSides: readonly Side[];
}

/**
 * 左右に1人ずつの2人の収録かを判定する（55分の収録で0.2秒ほど）。
 * 1本目の音声の20%・50%・80%の位置から20秒ずつ（位置は音声の長さで決める。重なる区間はまとめる）を、16kHz のステレオで読んで調べる。
 * 読めなければ例外（呼び出しの取り消しは AbortError のまま）
 */
export async function inspectStereo(
  file: string, media: MediaInfo, ffmpegPath: string, signal?: AbortSignal,
): Promise<StereoInspection> {
  if (media.channels !== 2) {
    return Object.freeze({ verdict: 'not_stereo', channels: media.channels, windows: 0, metrics: null, silentSides: [] });
  }
  const plan = windowPlan(audioDurationOf(media));
  const pooled = concatFrames(await readWindows(file, plan, ffmpegPath, signal));
  if (pooled.L.length === 0) {
    throw new Error('左右の音量を読み取れませんでした（音が入っていません）');
  }
  const m = metrics(pooled);
  const verdict = classify(m);
  return Object.freeze({
    verdict, channels: 2, windows: plan.length, metrics: m,
    silentSides: verdict === 'one_side_silent' ? silentSides(m) : [],
  });
}

/** 区間を並べて読む。1つでも読めなければ、ほかの区間を読んでいる ffmpeg もすぐ止める */
async function readWindows(
  file: string, plan: readonly ReadWindow[], ffmpegPath: string, signal?: AbortSignal,
): Promise<FrameLevels[]> {
  const siblings = new AbortController();
  const both = signal === undefined ? siblings.signal : AbortSignal.any([signal, siblings.signal]);
  try {
    return await Promise.all(plan.map((w) => readWindow(file, w, ffmpegPath, both)));
  } finally {
    // 読み終えていれば何も起きない。失敗したときは、まだ動いている読み込みを止める
    siblings.abort();
  }
}

async function readWindow(file: string, w: ReadWindow, ffmpegPath: string, signal?: AbortSignal): Promise<FrameLevels> {
  const args = [
    '-v', 'error', '-nostdin',
    '-ss', w.start.toFixed(3), '-t', w.dur.toFixed(3), ...inputArgs(file),
    ...audioStreamArgs(), '-vn', '-ac', '2', '-ar', String(INSPECT_SETTINGS.sampleRate),
    '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1',
  ];
  let stdout: Buffer;
  try {
    ({ stdout } = await run(ffmpegPath, args, { encoding: 'buffer', maxBuffer: MAX_WINDOW_BYTES, timeout: READ_TIMEOUT_MS, signal }));
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new Error(`左右の音量を読み取れませんでした（ffmpeg: ${readFailureReason(e, file)}）`);
  }
  return framesOf(toPcm(stdout));
}

/** 16bit の標本として読めるよう、そろった新しい領域に写す（Buffer は奇数の位置から始まることがある） */
function toPcm(buf: Buffer): Int16Array {
  const whole = buf.byteLength - (buf.byteLength % 4);
  return new Int16Array(new Uint8Array(buf.subarray(0, whole)).buffer);
}

/**
 * ffmpeg で区間を読めなかった理由（Claude とユーザーに伝える短い説明）。
 * コマンドライン（Node の「Command failed: …」）は入れず、読もうとしたファイルのパスはファイル名にする
 */
export function readFailureReason(e: unknown, file: string, timeoutMs: number = READ_TIMEOUT_MS): string {
  const err = e as { stderr?: Buffer | string; killed?: boolean; signal?: string | null; code?: unknown };
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '読んだ音が多すぎて受け取れませんでした';
  if (err.killed === true) return `${Math.round(timeoutMs / 1000)}秒たっても読み終わらないので止めました`;
  const stderr = (err.stderr?.toString() ?? '').split(file).join(basename(file));
  const first = stderr.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  if (first !== undefined) return first.slice(0, 200);
  if (typeof err.code === 'number') return `終了コード ${err.code}`;
  if (typeof err.signal === 'string' && err.signal.length > 0) return `${err.signal} で止まりました`;
  if (typeof err.code === 'string' && err.code.length > 0) return `起動できません（${err.code}）`;
  return '理由は分かりません';
}
