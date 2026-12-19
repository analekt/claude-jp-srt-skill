import { access, rename, rm, writeFile } from 'node:fs/promises';
import { locateBinary } from '../config.js';
import { audioStreamArgs, inputArgs } from '../media.js';
import { createStereoPowerStream, hasNonFinite, LEVEL_SETTINGS, levelsFromPowers, writeLevels } from '../stereo/levels.js';
import { SIDES, type Side } from '../stereo/split.js';
import type { JobRecord, Phase } from './record.js';
import { runCommand } from './runCommand.js';
import { speakersMark } from './speakers.js';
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
  readonly rec: JobRecord;
  readonly paths: JobPaths;
  readonly deps: PipelineDeps;
  readonly limits: PhaseTimeouts;
  /** 正式な名前に対する、この試みの書きかけの名前 */
  readonly part: (file: string) => string;
}

/** 片側の文字起こしの結果：失敗（PipelineOutcome）か、その側が空だったか */
type SideResult = { readonly failed: PipelineOutcome } | { readonly empty: boolean };

/** 音量を測った結果：失敗（PipelineOutcome）か、levels.f64 に書いたフレームの数 */
type Measured = { readonly failed: PipelineOutcome } | { readonly frames: number };

/**
 * 1回の読み込みで、1本目の音声（audioStreamArgs。判定と同じもの）の左と右を、それぞれ 16kHz モノラルの wav にする ffmpeg の引数。
 * 左右を混ぜずに片側だけを取る（手順0で左右を別々に文字起こししたときと同じフィルター）
 */
export function splitConvertArgs(source: string, left: string, right: string): string[] {
  const output = (side: Side, file: string) => [
    ...audioStreamArgs(), '-vn', '-af', `pan=mono|c0=${SIDE_CHANNEL[side]}`, '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', file,
  ];
  return ['-nostdin', '-v', 'error', '-y', ...inputArgs(source), ...output('L', left), ...output('R', right)];
}

/**
 * 1本目の音声（audioStreamArgs。判定と同じもの）を、16kHz ステレオの f32le（左右が交互）にして標準出力に流す ffmpeg の引数。
 * 手順0bで話者の判定の規則を確かめたときの音量（16kHz ステレオの float）と同じ作り方
 * （左右に分けた 16bit の wav から測ると、較正の山の位置がわずかに変わり、判定が変わることがあった）
 */
export function levelsArgs(source: string): string[] {
  return [
    '-nostdin', '-v', 'error', ...inputArgs(source), ...audioStreamArgs(),
    '-vn', '-ac', '2', '-ar', String(LEVEL_SETTINGS.sampleRate), '-f', 'f32le', 'pipe:1',
  ];
}

/**
 * 話者ごとに分けるジョブ：元の音声・動画 → 左右それぞれの 16kHz モノラル wav、元の音声・動画 → 左右の音量（levels.f64）
 * → 左・右の順に fluidaudiocli → cohere_raw.L.txt・cohere_raw.R.txt → 最後に speakers.json（左右がそろったしるし）。
 * 元のファイルを読むのは、文字起こしの前のこの2回だけ。
 * 片側の文字起こしが空なら（その側に話し声が無い）、空の結果を残してしるしに書く。左右とも空なら失敗にする。
 * 始める前に、前の試みのしるしと結果を消す（左と右のあいだで止まったものを、済んだものと取り違えない）。
 * 標準エラーは、2回の ffmpeg が cohere_log.txt、左右の fluidaudiocli が cohere_log.L.txt・cohere_log.R.txt
 */
export async function runStereoPipeline(rec: JobRecord, paths: JobPaths, deps: PipelineDeps): Promise<PipelineOutcome> {
  const tag = attemptTag(rec);
  const at: Attempt = {
    rec, paths, deps, limits: deps.timeouts ?? phaseTimeouts(rec.media.durationSec), part: (f) => `${f}.${tag}.part`,
  };
  const temporary = [
    ...SIDES.flatMap((s) => [at.part(paths.sides[s].audio), at.part(paths.sides[s].raw), paths.sides[s].audio]),
    at.part(paths.speakers), at.part(paths.levels),
  ];
  await Promise.all([paths.log, ...SIDES.map((s) => paths.sides[s].log)].map((f) => writeFile(f, '')));
  await rm(paths.speakers, { force: true });
  await Promise.all([...SIDES.map((s) => paths.sides[s].raw), paths.levels].map((f) => rm(f, { force: true })));
  try {
    const changed = await sourceProblem(rec, deps.config.allowedDirs);
    if (changed !== null) return failure({ message: changed, exitCode: null }, paths.log);
    const converted = await convertSides(at);
    if (converted) return converted;
    const measured = await measureLevels(at);
    if ('failed' in measured) return measured.failed;
    return await transcribeBoth(at, measured.frames);
  } finally {
    await Promise.all(temporary.map((f) => rm(f, { force: true })));
  }
}

/** 左・右の順に文字起こしし、最後にしるしを書く */
async function transcribeBoth(at: Attempt, frames: number): Promise<PipelineOutcome> {
  const { paths } = at;
  const empty = { L: false, R: false };
  for (const side of SIDES) {
    const result = await transcribeSide(side, at);
    if ('failed' in result) return result.failed;
    empty[side] = result.empty;
  }
  if (empty.L && empty.R) {
    return failure({ message: '左右とも、文字起こしの結果が空でした（音声に話し声が入っているか確かめてください）', exitCode: 0 }, paths.sides.R.log);
  }
  await writeFile(at.part(paths.speakers), `${JSON.stringify(speakersMark(empty, frames))}\n`);
  await rename(at.part(paths.speakers), paths.speakers);
  return { ok: true };
}

async function convertSides(at: Attempt): Promise<PipelineOutcome | null> {
  const { rec, paths, deps, limits } = at;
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

/**
 * 元のファイルから、フレームごとの左右の音量を計算して levels.f64 に書く（変換の段階のうち。55分の収録で約3秒）。
 * ffmpeg の標準出力（55分で 424MB）は少しずつ受け取って電力にするだけで、ディスクにもメモリにもまとめて置かない。
 * 文字起こしの前に行う（このあとは元のファイルを読まない）
 */
async function measureLevels(at: Attempt): Promise<Measured> {
  const { rec, paths, deps, limits } = at;
  const stream = createStereoPowerStream();
  const res = await runCommand(locateBinary(deps.config.ffmpegPath, deps.config.binDirs), levelsArgs(rec.sourcePath), {
    onStdout: stream.push, stderrPath: paths.log, signal: deps.signal, timeoutMs: limits.convertMs, onSpawn: deps.onChild,
  });
  const resFailure = await checkResult(res, 'ffmpeg で左右の音量を読み取れませんでした', limits.convertMs, paths.log);
  if (resFailure) return { failed: resFailure };
  const powers = stream.finish();
  const levels = levelsFromPowers(powers.L, powers.R);
  if (levels.n < 1) {
    const message = '左右の音量を読み取れませんでした（音声が短すぎて、10ms のフレームが1つもありません）';
    return { failed: await failure({ message, exitCode: null }, paths.log) };
  }
  if (hasNonFinite(levels)) {
    // 書いてしまうと、完了したジョブの結果を読めず、文字起こしし直しても同じものができるだけになる
    const message = '左右の音量を測れませんでした（録音に数でない値（NaN・無限大）の標本が入っています）。'
      + '編集ソフトで音声を書き出し直してから、transcribe_start を呼んでください';
    return { failed: await failure({ message, exitCode: null }, paths.log) };
  }
  await writeLevels(paths.levels, levels, at.part(paths.levels));
  return { frames: levels.n };
}

async function transcribeSide(side: Side, at: Attempt): Promise<SideResult> {
  const { paths, deps, limits } = at;
  const files = paths.sides[side];
  const rawPart = at.part(files.raw);
  const who = `${SIDE_NAME[side]}の人の声`;
  await deps.onPhase(SIDE_PHASE[side]);
  const asr = await runCommand(deps.config.cliPath, cliArgs(files.audio, deps.config.modelDir), {
    stdoutPath: rawPart, stderrPath: files.log, signal: deps.signal, timeoutMs: limits.transcribeMs, onSpawn: deps.onChild,
  });
  const asrFailure = await checkResult(asr, `fluidaudiocli（Cohere Transcribe）で、${who}の文字起こしが止まりました`, limits.transcribeMs, files.log);
  if (asrFailure) return { failed: asrFailure };
  const empty = !(await hasText(rawPart));
  // 空の側も、空の結果として残す（その側に話し声が無かった。読む側は speakers.json の empty を見る）
  if (empty && !(await access(rawPart).then(() => true, () => false))) await writeFile(rawPart, '');
  await rename(rawPart, files.raw);
  // 済んだ側の wav はすぐ消す（55分の収録で約100MB）
  await rm(files.audio, { force: true });
  return { empty };
}
