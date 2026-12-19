import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { SrtError } from '../errors.js';
import { isJobId } from '../jobId.js';
import { log } from '../log.js';
import { readLevels } from '../stereo/levels.js';
import type { Side } from '../stereo/split.js';
import { JobRecordSchema, type JobRecord } from './record.js';
import { readSpeakers, SPEAKERS_FILES } from './speakers.js';

/** 話者ごとに分けるジョブの、片側（左か右）のファイル */
export interface SidePaths {
  /** その側だけを取り出した 16kHz モノラルの wav（その側の文字起こしが済んだら消す） */
  readonly audio: string;
  /** その側の fluidaudiocli の標準出力そのまま（cohere_raw.txt と同じ形） */
  readonly raw: string;
  /** その側の fluidaudiocli の標準エラー（失敗の理由に、ほかの側の出力が混ざらないよう分ける） */
  readonly log: string;
}

export interface JobPaths {
  readonly dir: string;
  readonly record: string;
  /** ffmpeg で作る 16kHz モノラルの wav（文字起こしが済んだら消す） */
  readonly audio: string;
  /** fluidaudiocli の標準出力そのまま（run.sh の cohere_raw.txt と同じ形） */
  readonly raw: string;
  /** fluidaudiocli と ffmpeg の標準エラー（話者ごとに分けるジョブでは、左右に分ける ffmpeg のものだけ） */
  readonly log: string;
  /** build_srt が書いたファイルと中身のハッシュ（自分の書いたファイルだけを置き換えるため） */
  readonly outputs: string;
  /** 話者ごとに分けるジョブの、左と右のファイル */
  readonly sides: Readonly<Record<Side, SidePaths>>;
  /** 話者ごとに分けるジョブで、左右の文字起こしと音量がそろったしるし（最後に書く。speakers.ts） */
  readonly speakers: string;
  /** 話者ごとに分けるジョブの、フレームごとの左右の音量（stereo/levels.ts の writeLevels の形） */
  readonly levels: string;
}

/**
 * 文字起こしが済んだ結果のファイル（すべてそろっていれば、結果がある）。
 * 話者ごとに分けるジョブは、左右の文字起こし、左右の音量と、最後に書く speakers.json。
 * 左と右のあいだで止まったジョブは speakers.json が無いので、済んだものと取り違えない
 */
export function resultFiles(rec: Pick<JobRecord, 'split'>, paths: JobPaths): readonly string[] {
  return rec.split === 'left_right' ? [paths.speakers, paths.sides.L.raw, paths.sides.R.raw, paths.levels] : [paths.raw];
}

const exists = (f: string) => access(f).then(() => true, () => false);

/**
 * 使い回せる結果がそろっているか（resultFiles がすべてあるか）。
 * 話者ごとに分けるジョブは、speakers.json が今の形（version 2）であることと、levels.f64 を読めること
 * （大きさがしるしのフレームの数に合い、数でない値（NaN・無限大）が無い。get_text と同じ readLevels で中身まで確かめる。
 * 55分の収録で約5MB）も見る。手順1のジョブ（version 1。音量が無い）や音量の壊れたジョブは結果として数えないので、
 * transcribe_start で文字起こしし直す（壊れた音量を使い回して、get_text と transcribe_start のあいだを行き来しない）
 */
export async function hasCompleteResult(rec: Pick<JobRecord, 'split'>, paths: JobPaths): Promise<boolean> {
  const found = await Promise.all(resultFiles(rec, paths).map(exists));
  if (!found.every(Boolean)) return false;
  if (rec.split !== 'left_right') return true;
  const mark = await readSpeakers(paths.speakers);
  if (mark === null) return false;
  return readLevels(paths.levels, mark.frames).then(() => true, () => false);
}

/** ジョブの記録を、ジョブごとのフォルダの job.json に置く */
export class JobStore {
  /** ジョブのフォルダを並べるフォルダ（子のコマンドラインには、この下のパスが入る） */
  constructor(readonly root: string) {}

  paths(jobId: string): JobPaths {
    if (!isJobId(jobId)) {
      throw new SrtError('job_not_found', `受付番号の形が正しくありません: ${jobId}`);
    }
    const dir = join(this.root, jobId);
    return Object.freeze({
      dir,
      record: join(dir, 'job.json'),
      audio: join(dir, 'audio.wav'),
      raw: join(dir, 'cohere_raw.txt'),
      log: join(dir, 'cohere_log.txt'),
      outputs: join(dir, 'outputs.json'),
      sides: Object.freeze({
        L: Object.freeze({ audio: join(dir, 'audio.L.wav'), raw: join(dir, 'cohere_raw.L.txt'), log: join(dir, 'cohere_log.L.txt') }),
        R: Object.freeze({ audio: join(dir, 'audio.R.wav'), raw: join(dir, 'cohere_raw.R.txt'), log: join(dir, 'cohere_log.R.txt') }),
      }),
      speakers: join(dir, 'speakers.json'),
      levels: join(dir, SPEAKERS_FILES.levels),
    });
  }

  async read(jobId: string): Promise<JobRecord | null> {
    const file = this.paths(jobId).record;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JobRecordSchema.safeParse(JSON.parse(text));
      if (parsed.success) return Object.freeze(parsed.data);
      log.warn(`壊れたジョブの記録を無視します: ${file}`, parsed.error.issues.slice(0, 3));
    } catch (e) {
      log.warn(`読めないジョブの記録を無視します: ${file}`, e);
    }
    return null;
  }

  /** 一時ファイルに書いてから名前を変えるので、読む側が書きかけを見ることはない */
  async write(rec: JobRecord): Promise<JobRecord> {
    const { dir, record } = this.paths(rec.jobId);
    await mkdir(dir, { recursive: true });
    const tmp = `${record}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(rec, null, 1)}\n`, 'utf8');
      await rename(tmp, record);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    return rec;
  }

  async list(): Promise<JobRecord[]> {
    const names = await readdir(this.root).catch(() => [] as string[]);
    const records = await Promise.all(names.filter(isJobId).map((id) => this.read(id)));
    return records.filter((r): r is JobRecord => r !== null);
  }
}
