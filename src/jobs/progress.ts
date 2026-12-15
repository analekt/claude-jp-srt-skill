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

export function estimateProgress(rec: JobRecord, nowMs: number, speed = SPEED): Progress {
  if (rec.state === 'queued') return { percent: 0, remainingSec: null };
  if (rec.state === 'done') return { percent: 100, remainingSec: 0 };
  if (rec.state === 'failed') return { percent: null, remainingSec: null };

  const elapsed = Math.max(0, (nowMs - Date.parse(rec.phaseStartedAt ?? rec.startedAt ?? rec.createdAt)) / 1000);
  const convertTotal = Math.max(1, rec.media.durationSec / speed.convertRealtimeFactor);
  const transcribeTotal = speed.loadSec + rec.media.durationSec / speed.realtimeFactor;

  if (rec.phase === 'convert') {
    const done = Math.min(1, elapsed / convertTotal);
    return {
      percent: Math.round(CONVERT_SHARE * done),
      remainingSec: Math.round(Math.max(0, convertTotal - elapsed) + transcribeTotal),
    };
  }
  const done = Math.min(1, elapsed / transcribeTotal);
  return {
    percent: Math.min(MAX_RUNNING_PERCENT, Math.round(CONVERT_SHARE + (100 - CONVERT_SHARE - 1) * done)),
    remainingSec: Math.round(Math.max(0, transcribeTotal - elapsed)),
  };
}
