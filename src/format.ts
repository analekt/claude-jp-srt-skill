/** Claude に返す文面で使う、時間と大きさの書き方 */

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return m === 0 ? `${s}秒` : `${m}分${s % 60}秒`;
}

/** 10億バイトを1GBとして、小数1桁で書く（Finder と同じ数え方） */
export function formatGb(bytes: number): string {
  return `${(Math.max(0, bytes) / 1e9).toFixed(1)}GB`;
}
