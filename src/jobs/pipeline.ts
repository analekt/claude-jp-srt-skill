import { rename, rm, writeFile } from 'node:fs/promises';
import { locateBinary } from '../config.js';
import { inputArgs } from '../media.js';
import type { JobRecord } from './record.js';
import { runCommand } from './runCommand.js';
import type { JobPaths } from './store.js';
import {
  attemptTag, checkResult, cliArgs, failure, hasText, phaseTimeouts, sourceProblem,
  type PipelineDeps, type PipelineOutcome,
} from './pipelineSteps.js';

/** 元の音声・動画 → 16kHz モノラル wav → fluidaudiocli → cohere_raw.txt（話者ごとに分けないジョブ） */
export async function runPipeline(rec: JobRecord, paths: JobPaths, deps: PipelineDeps): Promise<PipelineOutcome> {
  const tag = attemptTag(rec);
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
