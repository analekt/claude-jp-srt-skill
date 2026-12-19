/**
 * 話者ごとに分けたジョブの build_srt で、字幕を作らなかった話者の文への修正・要確認・消した文を、
 * もう一方の話者の修正一覧に「右（R）の人（字幕なし）」として載せる（どの修正一覧にも載らずに消えないように）
 */
import type { SpeakerPlan } from './splitPlan.js';
import { removalReport } from './splitPlan.js';
import { correctionReport, type Applied, type ReviewItem } from './srt/corrections.js';
import type { Side } from './stereo/split.js';

export const SIDE_LABEL: Readonly<Record<Side, string>> = { L: '左（L）', R: '右（R）' };

/** その話者の修正（付け替えたあとの話者で分ける。消した文は元の話者。無い番号の修正はどの話者にも入れない） */
export function forSpeaker<T extends { readonly id: number }>(items: readonly T[], side: Side, plan: SpeakerPlan): T[] {
  return items.filter((c) => plan.finalSpeaker.get(c.id) === side);
}

export interface SkippedSection {
  /** 修正一覧の後ろに足す節（載せるものが無ければ空） */
  readonly text: string;
  /** 載せた文の番号（小さい順） */
  readonly ids: readonly number[];
  /** そのうち、修正・要確認のある文の番号（小さい順） */
  readonly itemIds: readonly number[];
  /** 載せた消した文の数 */
  readonly removedCount: number;
}

/** 見出しを1段下げる（修正一覧の中の1節にする） */
function demote(md: string): string {
  return md.replace(/^## /gm, '### ');
}

/** 字幕を作らなかった話者 side の、修正一覧に載せるはずだったもの */
export function skippedSection(side: Side, fixed: Applied, review: readonly ReviewItem[], plan: SpeakerPlan): SkippedSection {
  const applied = forSpeaker(fixed.applied, side, plan);
  const rejected = forSpeaker(fixed.rejected, side, plan);
  const items = forSpeaker(review, side, plan);
  const removed = plan.removed.filter((r) => r.speaker === side);
  const sortedIds = (xs: readonly { readonly id: number }[]) => [...new Set(xs.map((x) => x.id))].sort((a, b) => a - b);
  const ids = sortedIds([...applied, ...rejected, ...items, ...removed]);
  const itemIds = sortedIds([...applied, ...rejected, ...items]);
  if (ids.length === 0) return { text: '', ids, itemIds, removedCount: 0 };
  const label = SIDE_LABEL[side];
  // correctionReport の1行目（# 修正一覧（名前））は使わない
  const corrections = correctionReport({ name: label, segments: fixed.segments, applied, rejected, review: items })
    .split('\n').slice(2).join('\n');
  const text = [
    `## ${label}の人（字幕なし）`,
    '',
    `${label}の人の字幕は作らなかったので、その人の文への修正・要確認・消した文をここに載せます。`,
    '',
    demote(corrections).trimEnd(),
    '',
    demote(removalReport(side, plan, fixed.segments)),
  ].join('\n');
  return { text: `${text.trimEnd()}\n`, ids, itemIds, removedCount: removed.length };
}
