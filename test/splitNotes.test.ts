import { describe, expect, it } from 'vitest';
import { BACKCHANNEL_NOTE, mergeSpeakers, OVERLAP_NOTE } from '../src/splitNotes.js';
import type { Segment } from '../src/srt/sentences.js';

const seg = (id: number, s: number, e: number, text = `文${id}`): Segment => ({ id, s, e, text, words: [{ w: text, s, e }] });
const NONE = { L: [], R: [] };

describe('mergeSpeakers（左右の文を時刻順に並べ、通しの番号と注を付ける）', () => {
  it('開始の順に並べ、1から番号を振り直す。同じ開始なら左が先', () => {
    const merged = mergeSpeakers({ L: [seg(1, 0, 2), seg(2, 5, 7)], R: [seg(1, 3, 4.5), seg(2, 5, 6.5)] }, NONE);
    expect(merged.map((m) => [m.segment.id, m.speaker, m.segment.s])).toEqual([[1, 'L', 0], [2, 'R', 3], [3, 'L', 5], [4, 'R', 5]]);
    // 本文と時刻はそのまま
    expect(merged[1]!.segment).toMatchObject({ text: '文1', e: 4.5 });
  });

  it('片側が空でもよい', () => {
    const merged = mergeSpeakers({ L: [seg(1, 0, 2), seg(2, 3, 5)], R: [] }, NONE);
    expect(merged.map((m) => [m.segment.id, m.speaker])).toEqual([[1, 'L'], [2, 'L']]);
  });

  it('毎回同じ番号になる', () => {
    const sides = { L: [seg(1, 0, 2), seg(2, 3, 5)], R: [seg(1, 2, 3), seg(2, 3, 4)] };
    expect(mergeSpeakers(sides, NONE)).toEqual(mergeSpeakers(sides, NONE));
  });

  it('同じ側の、両方に残した単語と時刻が重なる文に「かぶり?」', () => {
    const merged = mergeSpeakers(
      { L: [seg(1, 0, 2), seg(2, 2, 4), seg(3, 10, 12)], R: [seg(1, 20, 22)] },
      { L: [{ start: 2.5, end: 3 }], R: [{ start: 0.5, end: 1 }] },
    );
    expect(merged.map((m) => m.notes)).toEqual([[], [OVERLAP_NOTE], [], []]);
  });

  it('文の境目にちょうど接する単語は、どちらの文にも付けない', () => {
    const merged = mergeSpeakers({ L: [seg(1, 0, 2), seg(2, 2, 4.5)], R: [] }, { L: [{ start: 1.5, end: 2 }], R: [] });
    expect(merged.map((m) => m.notes)).toEqual([[OVERLAP_NOTE], []]);
  });

  it('長さの無い単語は、その時刻を含む文（開始は含み、終了は含まない）に付ける', () => {
    const merged = mergeSpeakers({ L: [seg(1, 0, 2), seg(2, 2, 4.5)], R: [] }, { L: [{ start: 2, end: 2 }], R: [] });
    expect(merged.map((m) => m.notes)).toEqual([[], [OVERLAP_NOTE]]);
  });

  it('同じ話者が続く文の並び（ターン）の長さが1秒以下なら、その文すべてに「あいづち?」', () => {
    const merged = mergeSpeakers(
      { L: [seg(1, 0, 3), seg(2, 6, 9)], R: [seg(1, 3.2, 3.6), seg(2, 3.7, 4.2), seg(3, 9.5, 11)] },
      NONE,
    );
    // R の 3.2〜4.2 は2文で1.0秒ちょうど。9.5〜11 は1.5秒なので付けない
    expect(merged.map((m) => [m.speaker, m.notes])).toEqual([
      ['L', []], ['R', [BACKCHANNEL_NOTE]], ['R', [BACKCHANNEL_NOTE]], ['L', []], ['R', []],
    ]);
  });

  it('1文ずつは短くても、同じ話者が続いてターンが1秒を超えれば「あいづち?」を付けない', () => {
    const merged = mergeSpeakers(
      { L: [seg(1, 0, 3), seg(2, 6, 9)], R: [seg(1, 3.2, 3.6), seg(2, 3.7, 4.1), seg(3, 4.2, 4.6)] },
      NONE,
    );
    // R の3文はどれも0.4秒だが、3.2〜4.6 の1.4秒のターン
    expect(merged.map((m) => [m.speaker, m.notes])).toEqual([['L', []], ['R', []], ['R', []], ['R', []], ['L', []]]);
  });

  it('1秒を超える1文のターンには付けない。両方の注が付くこともある', () => {
    const merged = mergeSpeakers(
      { L: [seg(1, 0, 3), seg(2, 4, 4.8)], R: [seg(1, 3, 4.01)] },
      { L: [{ start: 4.1, end: 4.3 }], R: [] },
    );
    expect(merged.map((m) => m.notes)).toEqual([[], [], [OVERLAP_NOTE, BACKCHANNEL_NOTE]]);
  });
});
