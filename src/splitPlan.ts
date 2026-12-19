/**
 * 話者ごとに分けたジョブの build_srt で、修正を当てたあとの文に drop・backchannels・speaker_overrides を当て、話者ごとの文に分ける。
 * 当てる順は drop → backchannels → speaker_overrides。無い番号などの指定は、止めずに当てなかったものとして返す
 */
import { BACKCHANNEL_NOTE, type SpeakerSegment } from './splitNotes.js';
import { formatClock, type Segment } from './srt/sentences.js';
import type { Side } from './stereo/split.js';

type PerSide<T> = { readonly [S in Side]: T };

/** 「あいづち?」の文を残すか（keep）、まとめて消すか（drop） */
export const BACKCHANNEL_MODES = ['keep', 'drop'] as const;
export type Backchannels = (typeof BACKCHANNEL_MODES)[number];

export interface SpeakerOverride {
  readonly id: number;
  readonly speaker: Side;
}

export interface SplitEdits {
  /** 消す文の番号 */
  readonly drop: readonly number[];
  /** 話者を付け替える文 */
  readonly speakerOverrides: readonly SpeakerOverride[];
  /** drop なら「あいづち?」の文をまとめて消す（speaker_overrides にある文は残す） */
  readonly backchannels: Backchannels;
}

export interface EditRejected {
  readonly id: number;
  readonly field: 'drop' | 'speaker_overrides';
  readonly reason: string;
}

export interface RemovedSegment {
  readonly id: number;
  /** 消した文の元の話者 */
  readonly speaker: Side;
  readonly reason: 'drop' | 'backchannel';
}

export interface MovedSegment {
  readonly id: number;
  readonly from: Side;
  readonly to: Side;
}

export interface SpeakerPlan {
  /** 話者ごとの文（時刻の順） */
  readonly segments: PerSide<readonly Segment[]>;
  /** 文の番号 → 話者（付け替えたあと。消した文は元の話者） */
  readonly finalSpeaker: ReadonlyMap<number, Side>;
  readonly removed: readonly RemovedSegment[];
  readonly moved: readonly MovedSegment[];
  readonly rejected: readonly EditRejected[];
}

const NO_SUCH = 'その番号の文がない';
const BOTH = 'drop と speaker_overrides の両方にある（どちらも当てなかった）';
const TWICE = '同じ番号を違う話者に付け替える指定が2つ以上ある';

interface Checked {
  readonly drop: ReadonlySet<number>;
  readonly overrides: ReadonlyMap<number, Side>;
  /** speaker_overrides に書かれた番号（当てなかったものも含む。backchannels: drop で消さない） */
  readonly exempt: ReadonlySet<number>;
  readonly rejected: readonly EditRejected[];
}

/** 指定を確かめ、当てるものと当てないもの（理由つき）に分ける */
function checkEdits(known: ReadonlySet<number>, edits: SplitEdits): Checked {
  const dropIds = [...new Set(edits.drop)];
  const targets = new Map<number, Set<Side>>();
  for (const o of edits.speakerOverrides) targets.set(o.id, new Set([...(targets.get(o.id) ?? []), o.speaker]));
  const reasonOf = (id: number, field: EditRejected['field']): string | null => {
    if (!known.has(id)) return NO_SUCH;
    if (dropIds.includes(id) && targets.has(id)) return BOTH;
    if (field === 'speaker_overrides' && targets.get(id)!.size > 1) return TWICE;
    return null;
  };
  const rejected = [
    ...dropIds.map((id) => ({ id, field: 'drop' as const, reason: reasonOf(id, 'drop') })),
    ...[...targets.keys()].map((id) => ({ id, field: 'speaker_overrides' as const, reason: reasonOf(id, 'speaker_overrides') })),
  ].filter((r): r is EditRejected => r.reason !== null);
  const bad = (field: EditRejected['field'], id: number) => rejected.some((r) => r.field === field && r.id === id);
  return {
    drop: new Set(dropIds.filter((id) => !bad('drop', id))),
    overrides: new Map([...targets].filter(([id]) => !bad('speaker_overrides', id)).map(([id, set]) => [id, [...set][0]!])),
    exempt: new Set(targets.keys()),
    rejected,
  };
}

function removalOf(s: SpeakerSegment, c: Checked, edits: SplitEdits): RemovedSegment | null {
  const id = s.segment.id;
  if (c.drop.has(id)) return { id, speaker: s.speaker, reason: 'drop' };
  const backchannel = edits.backchannels === 'drop' && s.notes.includes(BACKCHANNEL_NOTE) && !c.exempt.has(id);
  return backchannel ? { id, speaker: s.speaker, reason: 'backchannel' } : null;
}

/**
 * fixed は修正を当てたあとの文（applyCorrections の結果。speakers と同じ順・同じ番号）。
 * speakers は読み込んだときの話者と注
 */
export function planSpeakers(fixed: readonly Segment[], speakers: readonly SpeakerSegment[], edits: SplitEdits): SpeakerPlan {
  const checked = checkEdits(new Set(speakers.map((s) => s.segment.id)), edits);
  const removed = speakers.map((s) => removalOf(s, checked, edits)).filter((r): r is RemovedSegment => r !== null);
  const gone = new Set(removed.map((r) => r.id));
  const finalSpeaker = new Map(speakers.map((s) => {
    const id = s.segment.id;
    return [id, gone.has(id) ? s.speaker : checked.overrides.get(id) ?? s.speaker] as const;
  }));
  const moved = speakers
    .filter((s) => !gone.has(s.segment.id) && finalSpeaker.get(s.segment.id) !== s.speaker)
    .map((s) => ({ id: s.segment.id, from: s.speaker, to: finalSpeaker.get(s.segment.id)! }));
  const kept = fixed.filter((seg) => !gone.has(seg.id));
  const of = (side: Side) => kept.filter((seg) => finalSpeaker.get(seg.id) === side);
  return { segments: { L: of('L'), R: of('R') }, finalSpeaker, removed, moved, rejected: checked.rejected };
}

/** 表の1マス。「|」と改行で表が崩れないようにする */
function cell(s: string): string {
  return s.replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|');
}

const REMOVAL_LABEL = { drop: 'drop', backchannel: `${BACKCHANNEL_NOTE}（backchannels: drop）` } as const;

/** その話者の修正一覧の後ろに足す、消した文とほかの話者から移した文の表（どちらも無ければ空） */
export function removalReport(side: Side, plan: SpeakerPlan, fixed: readonly Segment[]): string {
  const byId = new Map(fixed.map((s) => [s.id, s] as const));
  const row = (id: number, last: string) => {
    const seg = byId.get(id)!;
    return `| ${formatClock(seg.s)} | ${id} | ${cell(seg.text)} | ${last} |`;
  };
  const removed = plan.removed.filter((r) => r.speaker === side);
  const movedIn = plan.moved.filter((m) => m.to === side);
  const sections = [
    ...(removed.length === 0 ? [] : [
      `## 消した文（${removed.length}件）`, '', '| 時刻 | 文 | 本文 | 理由 |', '| --- | --- | --- | --- |',
      ...removed.map((r) => row(r.id, REMOVAL_LABEL[r.reason])), '',
    ]),
    ...(movedIn.length === 0 ? [] : [
      `## ほかの話者から移した文（${movedIn.length}件）`, '', '| 時刻 | 文 | 本文 | 元の話者 |', '| --- | --- | --- | --- |',
      ...movedIn.map((m) => row(m.id, m.from)), '',
    ]),
  ];
  return sections.join('\n');
}
