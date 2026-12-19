import type { JobRecord } from './record.js';

/**
 * fluidaudiocli は途中経過を出さないので、進み具合は経過時間からの見積もり。
 * 2026-12-15 の実測（M系Mac、Cohere 2.0 f16）：
 *   読み込み 約2秒（初回のみ約14秒）、373秒の音声を34秒（約11倍速）。
 * 見積もりが早く尽きないよう、少し遅めの値を使う。
 */
export const SPEED = Object.freeze({
  loadSec: 8,
  realtimeFactor: 10,
  convertRealtimeFactor: 200,
});

const CONVERT_SHARE = 5;
const MAX_RUNNING_PERCENT = 99;

export interface Progress {
  /** 0〜100。失敗したジョブは null */
  readonly percent: number | null;
  /** 残りの見積もり（秒）。待機中と失敗は null */
  readonly remainingSec: number | null;
}

/**
 * 変換に5%、文字起こしに残りの94%を当てる。話者ごとに分けるジョブは文字起こしが左と右の2回なので、
 * 1回に47%ずつ（左5〜52%、右52〜99%）。1回の時間は、どちらも音声全体の長さから見積もる
 */
export function estimateProgress(rec: JobRecord, nowMs: number, speed = SPEED): Progress {
  if (rec.state === 'queued') return { percent: 0, remainingSec: null };
  if (rec.state === 'done') return { percent: 100, remainingSec: 0 };
  if (rec.state === 'failed') return { percent: null, remainingSec: null };

  const elapsed = Math.max(0, (nowMs - Date.parse(rec.phaseStartedAt ?? rec.startedAt ?? rec.createdAt)) / 1000);
  const convertTotal = Math.max(1, rec.media.durationSec / speed.convertRealtimeFactor);
  const transcribeTotal = speed.loadSec + rec.media.durationSec / speed.realtimeFactor;
  const passes = rec.split === 'left_right' ? 2 : 1;

  if (rec.phase === 'convert') {
    const done = Math.min(1, elapsed / convertTotal);
    return {
      percent: Math.round(CONVERT_SHARE * done),
      remainingSec: Math.round(Math.max(0, convertTotal - elapsed) + transcribeTotal * passes),
    };
  }
  // 何回目の文字起こしか（0から）。右は左のあと
  const pass = rec.phase === 'transcribe_right' ? 1 : 0;
  const share = (100 - CONVERT_SHARE - 1) / passes;
  const done = Math.min(1, elapsed / transcribeTotal);
  return {
    percent: Math.min(MAX_RUNNING_PERCENT, Math.round(CONVERT_SHARE + share * (pass + done))),
    remainingSec: Math.round(Math.max(0, transcribeTotal - elapsed) + transcribeTotal * (passes - pass - 1)),
  };
}
