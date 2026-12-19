/**
 * 話者ごとに分けたジョブ（split: "left_right"）の、文字起こしが済んだ結果を、文字起こしをせずに作る。
 * 左右の文字起こしと音量は、声のかぶりの規則の試験の材料（test/fixtures/stereo/bleed。作った日本語と合成の音量）を使う
 */
import { mkdir, writeFile } from 'node:fs/promises';
import type { MediaInfo } from '../src/media.js';
import type { JobRecord } from '../src/jobs/record.js';
import { speakersMark } from '../src/jobs/speakers.js';
import type { JobStore } from '../src/jobs/store.js';
import { finish, newJob } from '../src/jobs/transitions.js';
import { writeLevels, type Levels } from '../src/stereo/levels.js';
import type { BuildView, SplitBuildView } from '../src/subtitleService.js';
import { AUDIO_MEDIA } from './helpers.js';
import { loadFixture } from './stereo/bleed/fixtures.js';

export interface SeedSplitJob {
  readonly jobId: string;
  readonly sourcePath: string;
  readonly media?: MediaInfo;
  readonly rawL: string;
  readonly rawR: string;
  readonly levels: Levels;
  /** 話し声が文字にならなかった側（speakers.json の empty） */
  readonly empty?: { readonly L: boolean; readonly R: boolean };
  readonly stamp?: { readonly size: number; readonly mtimeMs: number };
}

export async function seedSplitJob(store: JobStore, job: SeedSplitJob): Promise<JobRecord> {
  const rec = newJob({
    jobId: job.jobId, sourcePath: job.sourcePath, media: job.media ?? { ...AUDIO_MEDIA, channels: 2 },
    ownerPid: process.pid, now: new Date(), stamp: job.stamp, split: 'left_right',
  });
  const done = await store.write(finish(rec, new Date()));
  const paths = store.paths(job.jobId);
  await mkdir(paths.dir, { recursive: true });
  await writeFile(paths.sides.L.raw, job.rawL);
  await writeFile(paths.sides.R.raw, job.rawR);
  await writeLevels(paths.levels, job.levels);
  await writeFile(paths.speakers, JSON.stringify(speakersMark(job.empty ?? { L: false, R: false }, job.levels.n)));
  return done;
}

/** 規則の試験の材料（名前は test/fixtures/stereo/bleed の json） */
export function bleedCase(name: string): Pick<SeedSplitJob, 'rawL' | 'rawR' | 'levels'> {
  const fx = loadFixture(name);
  return { rawL: fx.rawL, rawR: fx.rawR, levels: fx.levels };
}

/** L−R の差が1種類しかない音量（2人を見分けられない） */
export function oneHumpLevels(n = 2000): Levels {
  const L = new Float64Array(n).fill(-20);
  const R = new Float64Array(n).fill(-36);
  return { L, R, frameSec: 0.01, n };
}

/** 1つのSRTにするジョブの build_srt の結果として受け取る（話者ごとの結果なら試験を失敗にする） */
export function monoView(view: BuildView | SplitBuildView): BuildView {
  if ('speakers' in view) throw new Error('1つのSRTの結果のはずが、話者ごとの結果が返りました');
  return view;
}
