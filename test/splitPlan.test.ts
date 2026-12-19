import { describe, expect, it } from 'vitest';
import { planSpeakers, removalReport } from '../src/splitPlan.js';
import { BACKCHANNEL_NOTE, OVERLAP_NOTE, type SegmentNote, type SpeakerSegment } from '../src/splitNotes.js';
import type { Segment } from '../src/srt/sentences.js';

const seg = (id: number, s: number, text = `文${id}`): Segment => ({ id, s, e: s + 1, text, words: [{ w: text, s, e: s + 1 }] });
const ss = (id: number, speaker: 'L' | 'R', notes: SegmentNote[] = []): SpeakerSegment => ({ segment: seg(id, id * 2), speaker, notes });

// 1 L, 2 R（あいづち?）, 3 L, 4 R（かぶり?）, 5 R（あいづち?）
const SPEAKERS = [ss(1, 'L'), ss(2, 'R', [BACKCHANNEL_NOTE]), ss(3, 'L'), ss(4, 'R', [OVERLAP_NOTE]), ss(5, 'R', [BACKCHANNEL_NOTE])];
const FIXED = SPEAKERS.map((s) => s.segment);
const KEEP = { drop: [], speakerOverrides: [], backchannels: 'keep' } as const;
const ids = (segs: readonly Segment[]) => segs.map((s) => s.id);

describe('planSpeakers（drop・backchannels・speaker_overrides を当て、話者ごとの文に分ける）', () => {
  it('何も指定しなければ、話者ごとに時刻の順に分ける', () => {
    const plan = planSpeakers(FIXED, SPEAKERS, KEEP);
    expect(ids(plan.segments.L)).toEqual([1, 3]);
    expect(ids(plan.segments.R)).toEqual([2, 4, 5]);
    expect(plan).toMatchObject({ removed: [], moved: [], rejected: [] });
  });

  it('修正を当てた文（fixed）を使う', () => {
    const fixed = FIXED.map((s) => (s.id === 4 ? { ...s, text: '直した文' } : s));
    expect(planSpeakers(fixed, SPEAKERS, KEEP).segments.R.map((s) => s.text)).toContain('直した文');
  });

  it('drop の文を消し、speaker_overrides の文を付け替える', () => {
    const plan = planSpeakers(FIXED, SPEAKERS, { ...KEEP, drop: [3, 3], speakerOverrides: [{ id: 4, speaker: 'L' }] });
    expect(ids(plan.segments.L)).toEqual([1, 4]);
    expect(ids(plan.segments.R)).toEqual([2, 5]);
    expect(plan.removed).toEqual([{ id: 3, speaker: 'L', reason: 'drop' }]);
    expect(plan.moved).toEqual([{ id: 4, from: 'R', to: 'L' }]);
    expect(plan.finalSpeaker.get(4)).toBe('L');
    // 消した文は元の話者のもの
    expect(plan.finalSpeaker.get(3)).toBe('L');
  });

  it('backchannels: drop は「あいづち?」の文を消す。speaker_overrides にある文は残す（同じ話者のままでもよい）', () => {
    const plan = planSpeakers(FIXED, SPEAKERS, { ...KEEP, backchannels: 'drop', speakerOverrides: [{ id: 5, speaker: 'R' }] });
    expect(ids(plan.segments.R)).toEqual([4, 5]);
    expect(plan.removed).toEqual([{ id: 2, speaker: 'R', reason: 'backchannel' }]);
    expect(plan.moved).toEqual([]);
  });

  it('drop にもある「あいづち?」の文は、drop で消したものとして数える', () => {
    const plan = planSpeakers(FIXED, SPEAKERS, { ...KEEP, backchannels: 'drop', drop: [2] });
    expect(plan.removed).toEqual([{ id: 2, speaker: 'R', reason: 'drop' }, { id: 5, speaker: 'R', reason: 'backchannel' }]);
  });

  it('無い番号、drop と speaker_overrides の両方にある番号、違う話者に2回付け替える番号は、当てずに知らせる', () => {
    const plan = planSpeakers(FIXED, SPEAKERS, {
      ...KEEP,
      drop: [9, 1],
      speakerOverrides: [{ id: 1, speaker: 'R' }, { id: 8, speaker: 'L' }, { id: 3, speaker: 'R' }, { id: 3, speaker: 'L' }],
    });
    expect(plan.rejected).toEqual([
      { id: 9, field: 'drop', reason: 'その番号の文がない' },
      { id: 1, field: 'drop', reason: 'drop と speaker_overrides の両方にある（どちらも当てなかった）' },
      { id: 1, field: 'speaker_overrides', reason: 'drop と speaker_overrides の両方にある（どちらも当てなかった）' },
      { id: 8, field: 'speaker_overrides', reason: 'その番号の文がない' },
      { id: 3, field: 'speaker_overrides', reason: '同じ番号を違う話者に付け替える指定が2つ以上ある' },
    ]);
    expect(ids(plan.segments.L)).toEqual([1, 3]);
    expect(plan.removed).toEqual([]);
  });

  it('入力を変えない', () => {
    const before = JSON.stringify(SPEAKERS);
    planSpeakers(FIXED, SPEAKERS, { drop: [1], speakerOverrides: [{ id: 2, speaker: 'L' }], backchannels: 'drop' });
    expect(JSON.stringify(SPEAKERS)).toBe(before);
  });
});

describe('removalReport（修正一覧に足す、消した文・移した文の表）', () => {
  it('その話者の消した文と、ほかの話者から移した文を表にする', () => {
    const plan = planSpeakers(FIXED, SPEAKERS, { drop: [2], speakerOverrides: [{ id: 3, speaker: 'R' }], backchannels: 'drop' });
    const md = removalReport('R', plan, FIXED);
    expect(md).toContain('## 消した文（2件）');
    expect(md).toContain('| 0:00:04.0 | 2 | 文2 | drop |');
    expect(md).toContain('| 0:00:10.0 | 5 | 文5 | あいづち?（backchannels: drop） |');
    expect(md).toContain('## ほかの話者から移した文（1件）');
    expect(md).toContain('| 0:00:06.0 | 3 | 文3 | L |');
  });

  it('何も無ければ空', () => {
    expect(removalReport('L', planSpeakers(FIXED, SPEAKERS, KEEP), FIXED)).toBe('');
  });
});
