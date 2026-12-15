import { formatDuration, formatGb } from './format.js';

export { formatGb };

/** モデルのダウンロードの段階。downloading＝取っている、verifying＝ハッシュを確かめている、
 * retrying＝途切れてつなぎ直す前の待ち、waiting_other＝このMacのほかのサーバーが取っている */
export type DownloadStage = 'downloading' | 'verifying' | 'retrying' | 'waiting_other';

export interface ModelProgress {
  readonly stage: DownloadStage;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  /** 途切れてつなぎ直した回数 */
  readonly retryCount: number;
  /** 残りの見積もり（秒）。速さがまだ分からないときは null */
  readonly remainingSec: number | null;
}

/** ダウンロードが失敗した理由（JobError.message の文面を決める） */
export type DownloadFailureInfo =
  | { readonly kind: 'network'; readonly downloadedBytes: number }
  /** 届くデータが合わず、取り直しが終わらない（プロキシなどの書き換え） */
  | { readonly kind: 'unstable'; readonly downloadedBytes: number }
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'corrupt'; readonly path: string }
  | { readonly kind: 'disk_full'; readonly needBytes: number }
  | { readonly kind: 'fs'; readonly dir: string; readonly code: string };

const MODEL_SIZE_TEXT = '約4.3GB';
const AFTER = '終わると自動で文字起こしに進みます';
const FAILED = '文字起こしのモデルをダウンロードできませんでした';

/** 確かめ終わるまでは 100% にしない */
export function downloadPercent(downloaded: number, total: number): number {
  return Math.min(99, Math.floor((downloaded / Math.max(1, total)) * 100));
}

export function downloadAcceptedMessage(durationSec: number, downloaded: number, total: number): string {
  const head = `文字起こしを受け付けました（音声 ${formatDuration(durationSec)}）。`;
  const tail = `${AFTER}。transcribe_status で終わるまで待ってください`;
  if (downloaded <= 0) {
    return `${head}初回だけ、文字起こしのモデル（${MODEL_SIZE_TEXT}）をダウンロードしてから始めます。`
      + `回線によって数分〜30分ほどかかり、${tail}`;
  }
  return `${head}文字起こしのモデルのダウンロードの続き（残り約${formatGb(total - downloaded)}）をしてから始めます。${tail}`;
}

export function notEnoughSpaceMessage(needBytes: number, freeBytes: number): string {
  return `Macの空き容量が足りないため、文字起こしのモデル（${MODEL_SIZE_TEXT}）をダウンロードできません。`
    + `あと約${formatGb(needBytes - freeBytes)}の空きが要ります（いまの空きは約${formatGb(freeBytes)}）。`
    + 'ゴミ箱を空にするなどして空きを作ってから、transcribe_start をもう一度呼んでください';
}

export function downloadStatusMessage(p: ModelProgress): string {
  const amount = `${formatGb(p.downloadedBytes)} / ${formatGb(p.totalBytes)}、約${downloadPercent(p.downloadedBytes, p.totalBytes)}%`;
  switch (p.stage) {
    case 'verifying':
      return `ダウンロードしたモデルのファイルを確かめています。${AFTER}`;
    case 'retrying':
      return `モデルのダウンロードが途切れたので、続きからつなぎ直しています（${amount}、${p.retryCount}回目）。${AFTER}`;
    case 'waiting_other':
      return `このMacのほかの Claude のアプリが、文字起こしのモデルをダウンロードしています（${amount}）。${AFTER}`;
    case 'downloading': {
      const eta = p.remainingSec === null ? '' : `、残り約${formatDuration(p.remainingSec)}の見積もり`;
      return `文字起こしのモデルをダウンロードしています（${amount}${eta}）。${AFTER}`;
    }
  }
}

export function downloadFailureMessage(f: DownloadFailureInfo): string {
  switch (f.kind) {
    case 'network':
      return `${FAILED}（ダウンロードが進まない状態が続きました。回線か配布元の Hugging Face の不調です）。`
        + `ダウンロードした${formatGb(f.downloadedBytes)}は残っているので、transcribe_start をもう一度呼ぶと続きから再開します`;
    case 'unstable':
      return `${FAILED}（配布元から届くデータが合わず、ファイルを取り終えられませんでした。`
        + 'プロキシや回線の中継が、データを書き換えているかもしれません）。'
        + `ダウンロードした${formatGb(f.downloadedBytes)}は残っているので、時間をおいて transcribe_start をもう一度呼ぶと続きから再開します`;
    case 'http':
      return `${FAILED}（配布元の Hugging Face が HTTP ${f.status} を返しました）。`
        + '時間をおいて transcribe_start をもう一度呼んでください。続くときは拡張の作者に知らせてください';
    case 'corrupt':
      return `${FAILED}（${f.path} が2回壊れていました）。transcribe_start をもう一度呼ぶと、そのファイルを最初からダウンロードし直します`;
    case 'disk_full':
      return `${FAILED}（Macの空き容量が足りません。あと約${formatGb(f.needBytes)}要ります）。`
        + '空きを作ってから transcribe_start をもう一度呼ぶと、続きから再開します';
    case 'fs':
      return `${FAILED}（モデルを置くフォルダーに書き込めません: ${f.dir}、${f.code}）`;
  }
}
