import { readFile, stat } from 'node:fs/promises';
import { SrtError } from './errors.js';
import { isJobId } from './jobId.js';
import type { JobRecord } from './jobs/record.js';
import type { JobStore } from './jobs/store.js';
import { convertRaw } from './srt/convert.js';
import type { Segment } from './srt/sentences.js';

export interface JobText {
  readonly rec: JobRecord;
  /** 番号付きの文（1字ごとの時刻つき）。get_text と build_srt の元になる */
  readonly segments: readonly Segment[];
}

interface Cached {
  readonly key: string;
  /** 読み終わる前から覚えておき、同時に呼ばれても読むのは1回にする */
  readonly segments: Promise<readonly Segment[]>;
}

/**
 * 文字起こしの済んだジョブの結果を読み、文に分ける。
 * 55分の収録で約1秒かかるので、直近の1件を覚えておく（get_text を何ページも呼ぶため）。
 * 結果のファイルの大きさと更新時刻が変われば、読み直す。読めなかったときは覚えない。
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
    if (rec.split === 'left_right') {
      // 手順2（話者の判定と、話者ごとの読み込み・書き出し）で置き換える。それまではサーバーの不具合と取り違えないよう、種類つきで返す
      throw new SrtError(
        'job_not_done',
        '話者ごとに分けた文字起こしを字幕にする機能は、まだできていません（開発中）。'
          + 'いつもどおり1つのSRTにするなら、split: "none" で transcribe_start を呼び直してください',
      );
    }
    const rawPath = this.store.paths(jobId).raw;
    const info = await stat(rawPath).catch(() => null);
    if (info === null) {
      throw new SrtError('job_not_found', '文字起こしの結果が見つかりません。transcribe_start をもう一度呼んでください');
    }
    const key = `${jobId}:${info.size}:${info.mtimeMs}`;
    const entry = this.cached?.key === key ? this.cached : this.startLoading(key, rawPath);
    return { rec, segments: await entry.segments };
  }

  private startLoading(key: string, rawPath: string): Cached {
    const entry: Cached = {
      key,
      segments: readFile(rawPath, 'utf8').then((text) => Object.freeze(convertRaw(text).segments)),
    };
    this.cached = entry;
    // 失敗は呼び出し元へ届く（load の await）。ここでは覚えたものを忘れるだけ
    entry.segments.catch(() => {
      if (this.cached === entry) this.cached = null;
    });
    return entry;
  }
}

function assertDone(rec: JobRecord): void {
  switch (rec.state) {
    case 'done':
      return;
    case 'failed':
      throw new SrtError('job_not_done', `文字起こしに失敗しています（${rec.error?.message ?? '理由不明'}）。transcribe_start でやり直してください`);
    default:
      throw new SrtError('job_not_done', 'まだ文字起こしの途中です。transcribe_status で終わるまで待ってください');
  }
}
