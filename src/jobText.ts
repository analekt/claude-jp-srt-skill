import { readFile, stat } from 'node:fs/promises';
import { SrtError } from './errors.js';
import { isJobId } from './jobId.js';
import type { JobRecord } from './jobs/record.js';
import { resultFiles, type JobPaths, type JobStore } from './jobs/store.js';
import { loadSplitText, type SplitText } from './splitText.js';
import { convertRaw } from './srt/convert.js';
import type { Segment } from './srt/sentences.js';
import { BLEED_RULE_VERSION } from './stereo/bleed/attribute.js';

export interface JobText {
  readonly rec: JobRecord;
  /** 番号付きの文（1字ごとの時刻つき）。get_text と build_srt の元になる。話者ごとに分けたジョブでは、左右を時刻の順に並べたもの */
  readonly segments: readonly Segment[];
  /** 話者ごとに分けたジョブだけ：文ごとの話者と注（segments と同じ順・同じ文）。1つのSRTにするジョブは null */
  readonly split: SplitText | null;
}

interface Loaded {
  readonly segments: readonly Segment[];
  readonly split: SplitText | null;
}

interface Cached {
  readonly key: string;
  /** 読み終わる前から覚えておき、同時に呼ばれても読むのは1回にする */
  readonly loaded: Promise<Loaded>;
}

/**
 * 文字起こしの済んだジョブの結果を読み、文に分ける。
 * 55分の収録で、1つのSRTにするジョブは約1秒、話者ごとに分けたジョブは初めて読むときに約2秒かかるので、
 * 直近の1件を覚えておく（get_text を何ページも呼ぶため）。
 * 結果のファイルどれかの大きさか更新時刻、または話者の判定の規則の版が変われば、読み直す。読めなかったときは覚えない。
 */
export class JobTextLoader {
  private cached: Cached | null = null;

  constructor(private readonly store: JobStore) {}

  async load(jobId: string): Promise<JobText> {
    const rec = isJobId(jobId) ? await this.store.read(jobId) : null;
    if (rec === null) {
      throw new SrtError('job_not_found', `受付番号 ${jobId} が見つかりません。transcribe_start からやり直してください`);
    }
    assertDone(rec);
    const paths = this.store.paths(jobId);
    const key = await cacheKey(rec, paths);
    const entry = this.cached?.key === key ? this.cached : this.startLoading(key, rec, paths);
    const { segments, split } = await entry.loaded;
    return { rec, segments, split };
  }

  private startLoading(key: string, rec: JobRecord, paths: JobPaths): Cached {
    const entry: Cached = { key, loaded: rec.split === 'left_right' ? loadSplit(paths) : loadMono(paths.raw) };
    this.cached = entry;
    // 失敗は呼び出し元へ届く（load の await）。ここでは覚えたものを忘れるだけ
    entry.loaded.catch(() => {
      if (this.cached === entry) this.cached = null;
    });
    return entry;
  }
}

/** 覚えた結果の鍵：受付番号、結果のファイルすべての大きさと更新時刻、（話者ごとに分けるジョブは）判定の規則の版 */
async function cacheKey(rec: JobRecord, paths: JobPaths): Promise<string> {
  const infos = await Promise.all(resultFiles(rec, paths).map((f) => stat(f).catch(() => null)));
  const stamps = infos.map((info) => {
    if (info === null) {
      throw new SrtError('job_not_found', '文字起こしの結果が見つかりません。transcribe_start をもう一度呼んでください');
    }
    return `${info.size}:${info.mtimeMs}`;
  });
  return [rec.jobId, ...stamps, ...(rec.split === 'left_right' ? [BLEED_RULE_VERSION] : [])].join(':');
}

async function loadMono(rawPath: string): Promise<Loaded> {
  const text = await readFile(rawPath, 'utf8');
  return { segments: Object.freeze(convertRaw(text).segments), split: null };
}

async function loadSplit(paths: JobPaths): Promise<Loaded> {
  const split = await loadSplitText(paths);
  return { segments: Object.freeze(split.segments.map((s) => s.segment)), split };
}

/**
 * 話者ごとに分けるジョブで、失敗したジョブを get_text・build_srt に渡されたときの文（モノラルのジョブは今までどおりの文）。
 * 理由が自分で次にすること（transcribe_start を呼ぶ前にすること）を言っていれば、それと食い違わないよう言葉を足さない。
 * 言っていなければ、理由を確かめてから transcribe_start を呼び直すよう足す
 */
export function failedJobMessage(reason: string | undefined): string {
  if (reason !== undefined && reason.includes('transcribe_start')) return `文字起こしに失敗しています: ${reason}`;
  return `文字起こしに失敗しています（${reason ?? '理由不明'}）。理由を確かめてから transcribe_start を呼び直してください`;
}

function assertDone(rec: JobRecord): void {
  switch (rec.state) {
    case 'done':
      return;
    case 'failed':
      // モノラルのジョブは今までどおりの文にする（モノラルの動きは変えない）
      if (rec.split !== 'left_right') {
        throw new SrtError('job_not_done', `文字起こしに失敗しています（${rec.error?.message ?? '理由不明'}）。transcribe_start でやり直してください`);
      }
      throw new SrtError('job_not_done', failedJobMessage(rec.error?.message));
    default:
      throw new SrtError('job_not_done', 'まだ文字起こしの途中です。transcribe_status で終わるまで待ってください');
  }
}
