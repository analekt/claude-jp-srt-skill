/**
 * build_srt の、1つのSRTのときと話者ごとに分けたときで共通の部品（頼みの形、点検の返し方、警告）
 */
import { stat } from 'node:fs/promises';
import { fontSizeLimits } from './fontSize.js';
import type { JobRecord } from './jobs/record.js';
import { names } from './outputPair.js';
import type { CheckResult } from './srt/check.js';
import type { Correction, ReviewItem } from './srt/corrections.js';
import { DEFAULT_PUNCTUATION, type PunctuationMode } from './srt/punctuation.js';
import type { Backchannels, SpeakerOverride } from './splitPlan.js';

/** build_srt が返す点検の問題の上限（全件は数百件になることがある） */
export const ISSUES_LISTED = 30;

export interface BuildRequest {
  readonly jobId: string;
  readonly lines: number;
  readonly charsPerLine: number;
  readonly corrections: readonly Correction[];
  readonly review: readonly ReviewItem[];
  /** 句読点の扱い。無いときは DEFAULT_PUNCTUATION（space） */
  readonly punctuation?: PunctuationMode;
  /** 話者ごとに分けたジョブだけ：消す文の番号 */
  readonly drop?: readonly number[];
  /** 話者ごとに分けたジョブだけ：話者を付け替える文 */
  readonly speakerOverrides?: readonly SpeakerOverride[];
  /** 話者ごとに分けたジョブだけ：「あいづち?」の文をまとめて消すか（既定 keep） */
  readonly backchannels?: Backchannels;
}

export interface SettingsView {
  readonly lines: number;
  readonly chars_per_line: number;
  readonly frame_rate: string | null;
  readonly punctuation: PunctuationMode;
}

export interface CheckView {
  readonly summary: string;
  readonly issue_count: number;
  readonly issues: readonly string[];
  readonly omitted: number;
}

export interface FontView {
  readonly fhd_1920: number;
  readonly uhd_3840: number;
  readonly source: { readonly width: number; readonly px: number } | null;
}

export interface RejectedView {
  readonly id: number;
  readonly before: string;
  readonly after: string;
  readonly reason: string;
}

export function punctuationOf(req: BuildRequest): PunctuationMode {
  return req.punctuation ?? DEFAULT_PUNCTUATION;
}

export function frameRateOf(rec: JobRecord): string | null {
  return rec.media.kind === 'video' ? rec.media.frameRate : null;
}

export function settingsView(req: BuildRequest, rec: JobRecord): SettingsView {
  return { lines: req.lines, chars_per_line: req.charsPerLine, frame_rate: frameRateOf(rec), punctuation: punctuationOf(req) };
}

/** 点検の結果（問題は先頭の ISSUES_LISTED 件だけ） */
export function checkView(check: CheckResult): CheckView {
  const { issues, summary } = check;
  return {
    summary,
    issue_count: issues.length,
    issues: issues.slice(0, ISSUES_LISTED),
    omitted: Math.max(0, issues.length - ISSUES_LISTED),
  };
}

export function fontView(req: BuildRequest, rec: JobRecord): FontView {
  const font = fontSizeLimits(req.charsPerLine, rec.media.kind === 'video' ? rec.media.width : null);
  return { fhd_1920: font.fhd, uhd_3840: font.uhd, source: font.source };
}

export function rejectedView(rejected: readonly (Correction & { readonly reason: string })[]): RejectedView[] {
  return rejected.map((c) => ({ id: c.id, before: c.before ?? '', after: c.after ?? '', reason: c.reason }));
}

/** 書いている途中で起きたこと（名前の選び直し、書いたことの記録の失敗） */
export function writeWarnings(abandoned: readonly string[], unrecorded: readonly string[], pairOf: string): string[] {
  const left = abandoned.length === 0 ? [] : [
    `書いている途中で同じ名前のファイルが現れたので、別の名前に書き直しました。先に書いた ${names(abandoned)} は、今回の ${pairOf} と対になっていません`,
  ];
  const lost = unrecorded.length === 0 ? [] : [
    `${names(unrecorded)} を書いたことを記録できなかったので、次に build_srt を呼ぶと、消さずに別の名前（_2 など）に書きます`,
  ];
  return [...left, ...lost];
}

/** 文字起こしのあとで、元のファイルが無くなったり書き換えられたりしていないか */
export async function sourceWarnings(rec: JobRecord): Promise<string[]> {
  const info = await stat(rec.sourcePath).catch(() => null);
  if (info === null) {
    return [`元のファイルが見つかりません（${rec.sourcePath}）。字幕は元のファイルがあったフォルダーに書きました`];
  }
  const sizeChanged = rec.sourceSize !== null && info.size !== rec.sourceSize;
  const timeChanged = rec.sourceMtimeMs !== null && info.mtimeMs !== rec.sourceMtimeMs;
  if (sizeChanged || timeChanged) {
    return ['文字起こしのあとで元のファイルが書き換えられています。字幕の時刻がずれていたら、transcribe_start からやり直してください'];
  }
  return [];
}

/** 1つのSRTにするジョブに、話者ごとに分けたジョブだけの指定が渡されたか（既定の値は数えない） */
export function hasSplitEdits(req: BuildRequest): boolean {
  return (req.drop?.length ?? 0) > 0 || (req.speakerOverrides?.length ?? 0) > 0 || req.backchannels === 'drop';
}

export const SPLIT_EDITS_IGNORED =
  'drop・speaker_overrides・backchannels は、話者ごとに分けたジョブ（split: "left_right"）でだけ使います。このジョブは1つのSRTなので、使いませんでした';
