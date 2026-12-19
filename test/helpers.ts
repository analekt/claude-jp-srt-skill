import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { MediaInfo } from '../src/media.js';
import { MODEL_FILES } from '../src/model.js';
import type { JobRecord } from '../src/jobs/record.js';
import type { JobStore } from '../src/jobs/store.js';
import type { SplitProposalView, StartView } from '../src/views.js';
import { finish, newJob } from '../src/jobs/transitions.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const FIXTURES = join(HERE, 'fixtures', 'media');
export const FAKE_CLI = join(HERE, 'fake', 'fake-fluidaudiocli.sh');
export const SAMPLE_RAW = join(HERE, 'fake', 'cohere_raw.sample.txt');
/** 偽の fluidaudiocli が右の音声（audio.R.wav）に返す文字起こし */
export const SAMPLE_RAW_R = join(HERE, 'fake', 'cohere_raw.sample.R.txt');

/** transcribe_start が受け付けたときの返事。話者ごとに分けるかの提案（job_id が無い）が返ったら失敗にする */
export async function accepted(res: Promise<StartView | SplitProposalView>): Promise<StartView> {
  const view = await res;
  if (!('job_id' in view)) throw new Error(`受け付けずに、話者ごとに分けるかの提案が返りました: ${view.message}`);
  return view;
}

/** ffmpeg の sine（振幅 1/8）の大きさ（dBFS。左右の判定のフレームと同じく、電力から測った値） */
const SINE_DBFS = 20 * Math.log10(0.125 / Math.SQRT2);

/**
 * 1人の声だけのステレオの wav を作る。左は試験用の音声に2秒の間を2回はさんだもの（約18秒）、
 * 右は空いた入力にずっと入っている 50Hz のハム（humDb dBFS）。
 * 使っていない入力のハムや雑音、タイムコードのような、大きさの変わらない音だけの側を試すための材料
 */
export async function makeSpeechWithHum(ffmpeg: string, out: string, humDb: number): Promise<void> {
  await promisify(execFile)(ffmpeg, [
    '-v', 'error', '-y', '-i', join(FIXTURES, 'audio.wav'),
    '-f', 'lavfi', '-i', 'sine=frequency=50:sample_rate=16000:duration=60',
    '-filter_complex',
    '[0:a]asplit=2[a][b];[a]apad=pad_dur=2[a2];[b]apad=pad_dur=2[b2];[a2][b2]concat=n=2:v=0:a=1[l];'
      + `[1:a]volume=${(humDb - SINE_DBFS).toFixed(2)}dB[r];[l][r]amerge=inputs=2[o]`,
    '-map', '[o]', '-c:a', 'pcm_s16le', out,
  ]);
}

export async function makeTmpDir(prefix = 'cohere-srt-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** モデルのフォルダの形だけをまねる（中身は空） */
export async function makeModelDir(root: string): Promise<string> {
  const dir = join(root, 'model');
  await mkdir(dir, { recursive: true });
  for (const name of MODEL_FILES) {
    if (name.endsWith('.mlmodelc')) {
      await mkdir(join(dir, name), { recursive: true });
    } else {
      await writeFile(join(dir, name), '{}');
    }
  }
  return dir;
}

/** すでに終了したプロセスの番号を返す（「持ち主が死んだジョブ」の再現に使う） */
export async function deadPid(): Promise<number> {
  const child = spawn('true');
  const pid = child.pid;
  if (pid === undefined) throw new Error('could not spawn');
  await new Promise<void>((resolve) => child.on('exit', () => resolve()));
  return pid;
}

/** 環境変数を一時的に変え、終わったら元に戻す */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** 音声のメディア情報（ジョブの記録を直接作る試験で使う） */
export const AUDIO_MEDIA: MediaInfo = Object.freeze({
  kind: 'audio', durationSec: 60, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1,
});

/** 横長の動画（1280×720、29.97fps）のメディア情報 */
export const VIDEO_MEDIA: MediaInfo = Object.freeze({
  kind: 'video', durationSec: 60, width: 1280, height: 720, fps: 29.97, frameRate: '30000/1001', rotation: 0, channels: 2,
});

/**
 * fluidaudiocli の出力の形（本文の行＋1字ずつの単語の行）を合成する。
 * 文は1秒ずつ空けて並べ、1字を0.2秒とする。句読点は単語の行に出さない（Cohere と同じ）
 */
export function makeRaw(sentences: readonly string[]): string {
  const words: string[] = [];
  let t = 0.5;
  for (const s of sentences) {
    for (const c of s) {
      if ('、。？！'.includes(c)) continue;
      words.push(`[${t.toFixed(2).padStart(8)} - ${(t + 0.2).toFixed(2).padStart(8)}] ${c}`);
      t += 0.2;
    }
    t += 1.0;
  }
  return `${sentences.join('')}\n${words.join('\n')}\n`;
}

export interface SeedJob {
  readonly jobId: string;
  readonly sourcePath: string;
  readonly media?: MediaInfo;
  readonly raw: string;
  readonly stamp?: { readonly size: number; readonly mtimeMs: number };
}

/** 文字起こしが済んだジョブ（記録と cohere_raw.txt）を、文字起こしをせずに作る */
export async function seedDoneJob(store: JobStore, job: SeedJob): Promise<JobRecord> {
  const rec = newJob({
    jobId: job.jobId, sourcePath: job.sourcePath, media: job.media ?? AUDIO_MEDIA,
    ownerPid: process.pid, now: new Date(), stamp: job.stamp,
  });
  const done = await store.write(finish(rec, new Date()));
  await writeFile(store.paths(job.jobId).raw, job.raw);
  return done;
}
