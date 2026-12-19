import { rename, rm, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { locateBinary } from '../config.js';
import { inputArgs } from '../media.js';
import { SIDES, type Side } from '../stereo/split.js';
import type { JobRecord, Phase } from './record.js';
import { runCommand } from './runCommand.js';
import type { JobPaths } from './store.js';
import {
  attemptTag, checkResult, cliArgs, failure, hasText, phaseTimeouts, sourceProblem,
  type PhaseTimeouts, type PipelineDeps, type PipelineOutcome,
} from './pipelineSteps.js';

const SIDE_PHASE: Readonly<Record<Side, Phase>> = { L: 'transcribe_left', R: 'transcribe_right' };
const SIDE_NAME: Readonly<Record<Side, string>> = { L: '左', R: '右' };
/** ffmpeg の pan で取るチャンネル（c0＝左、c1＝右） */
const SIDE_CHANNEL: Readonly<Record<Side, string>> = { L: 'c0', R: 'c1' };

/** 1回の試みで使うもの */
interface Attempt {
  readonly paths: JobPaths;
  readonly deps: PipelineDeps;
  readonly limits: PhaseTimeouts;
  /** 正式な名前に対する、この試みの書きかけの名前 */
  readonly part: (file: string) => string;
}

/**
 * 1回の読み込みで、1本目の音声（0:a:0。判定と同じもの）の左と右を、それぞれ 16kHz モノラルの wav にする ffmpeg の引数。
 * 左右を混ぜずに片側だけを取る（手順0で左右を別々に文字起こししたときと同じフィルター）。
 * 分けない変換は -map なしで ffmpeg に選ばせるので、音声が2本以上のファイルでは読む音声が違うことがある（media.ts の parseProbe）
 */
export function splitConvertArgs(source: string, left: string, right: string): string[] {
  const output = (side: Side, file: string) => [
    '-map', '0:a:0', '-vn', '-af', `pan=mono|c0=${SIDE_CHANNEL[side]}`, '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', file,
  ];
  return ['-nostdin', '-v', 'error', '-y', ...inputArgs(source), ...output('L', left), ...output('R', right)];
}

/**
 * 話者ごとに分けるジョブ：元の音声・動画 → 左右それぞれの 16kHz モノラル wav → 左・右の順に fluidaudiocli
 * → cohere_raw.L.txt・cohere_raw.R.txt → 最後に speakers.json（左右がそろったしるし）。
 * 始める前に、前の試みのしるしと結果を消す（左と右のあいだで止まったものを、済んだものと取り違えない）。
 * 標準エラーは、左右に分ける ffmpeg が cohere_log.txt、左右の fluidaudiocli が cohere_log.L.txt・cohere_log.R.txt
 */
export async function runStereoPipeline(rec: JobRecord, paths: JobPaths, deps: PipelineDeps): Promise<PipelineOutcome> {
  const tag = attemptTag(rec);
  const at: Attempt = { paths, deps, limits: deps.timeouts ?? phaseTimeouts(rec.media.durationSec), part: (f) => `${f}.${tag}.part` };
  const temporary = [
    ...SIDES.flatMap((s) => [at.part(paths.sides[s].audio), at.part(paths.sides[s].raw), paths.sides[s].audio]),
    at.part(paths.speakers),
  ];
  await Promise.all([paths.log, ...SIDES.map((s) => paths.sides[s].log)].map((f) => writeFile(f, '')));
  await rm(paths.speakers, { force: true });
  await Promise.all(SIDES.map((s) => rm(paths.sides[s].raw, { force: true })));
  try {
    const changed = await sourceProblem(rec, deps.config.allowedDirs);
    if (changed !== null) return failure({ message: changed, exitCode: null }, paths.log);
    const convFailure = await convertSides(rec, at);
    if (convFailure) return convFailure;
    for (const side of SIDES) {
      const sideFailure = await transcribeSide(side, at);
      if (sideFailure) return sideFailure;
    }
    await writeFile(at.part(paths.speakers), `${JSON.stringify(speakersMark(paths))}\n`);
    await rename(at.part(paths.speakers), paths.speakers);
    return { ok: true };
  } finally {
    await Promise.all(temporary.map((f) => rm(f, { force: true })));
  }
}

async function convertSides(rec: JobRecord, at: Attempt): Promise<PipelineOutcome | null> {
  const { paths, deps, limits } = at;
  const left = at.part(paths.sides.L.audio);
  const right = at.part(paths.sides.R.audio);
  await deps.onPhase('convert');
  const conv = await runCommand(locateBinary(deps.config.ffmpegPath, deps.config.binDirs), splitConvertArgs(rec.sourcePath, left, right), {
    stderrPath: paths.log, signal: deps.signal, timeoutMs: limits.convertMs, onSpawn: deps.onChild,
  });
  const convFailure = await checkResult(conv, 'ffmpeg で音声を左右の wav に分けられませんでした', limits.convertMs, paths.log);
  if (convFailure) return convFailure;
  await rename(left, paths.sides.L.audio);
  await rename(right, paths.sides.R.audio);
  return null;
}

async function transcribeSide(side: Side, at: Attempt): Promise<PipelineOutcome | null> {
  const { paths, deps, limits } = at;
  const files = paths.sides[side];
  const rawPart = at.part(files.raw);
  const who = `${SIDE_NAME[side]}の人の声`;
  await deps.onPhase(SIDE_PHASE[side]);
  const asr = await runCommand(deps.config.cliPath, cliArgs(files.audio, deps.config.modelDir), {
    stdoutPath: rawPart, stderrPath: files.log, signal: deps.signal, timeoutMs: limits.transcribeMs, onSpawn: deps.onChild,
  });
  const asrFailure = await checkResult(asr, `fluidaudiocli（Cohere Transcribe）で、${who}の文字起こしが止まりました`, limits.transcribeMs, files.log);
  if (asrFailure) return asrFailure;
  if (!(await hasText(rawPart))) {
    return failure({ message: `${who}の文字起こしの結果が空でした（${SIDE_NAME[side]}に話し声が入っているか確かめてください）`, exitCode: 0 }, files.log);
  }
  await rename(rawPart, files.raw);
  // 済んだ側の wav はすぐ消す（55分の収録で約100MB）
  await rm(files.audio, { force: true });
  return null;
}

/** speakers.json の中身（左右それぞれの文字起こしのファイル名） */
function speakersMark(paths: JobPaths): { version: 1; sides: Record<Side, string> } {
  return { version: 1, sides: { L: basename(paths.sides.L.raw), R: basename(paths.sides.R.raw) } };
}
