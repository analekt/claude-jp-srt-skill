/**
 * 話者ごとに分けたジョブで、左右の文を1つの並びにし、通しの番号と注を付ける（get_text と build_srt の元）。
 * 注は2つ：
 * - 「かぶり?」：両側とも強い長い連なりで、左右の両方に残した単語と時刻が重なる文（同じ言葉が両方の字幕に出るかもしれない）
 * - 「あいづち?」：同じ話者が続く文の並び（ターン）が1秒以下のとき、その文すべて（相づちか、相手の言葉の切れ端のことが多い）
 */
import type { Segment } from './srt/sentences.js';
import type { Side } from './stereo/split.js';

export const OVERLAP_NOTE = 'かぶり?';
export const BACKCHANNEL_NOTE = 'あいづち?';
export type SegmentNote = typeof OVERLAP_NOTE | typeof BACKCHANNEL_NOTE;

/** これ以下の長さ（秒）のターンを「あいづち?」にする */
export const BACKCHANNEL_MAX_SEC = 1.0;
/** 時刻は 1 ms に丸めてあるので、引き算の誤差だけを許す */
const EPS = 1e-6;

export interface TimeSpan {
  readonly start: number;
  readonly end: number;
}

/** 通しの番号を振り直した文と、その話者と注 */
export interface SpeakerSegment {
  readonly segment: Segment;
  readonly speaker: Side;
  readonly notes: readonly SegmentNote[];
}

type PerSide<T> = { readonly [S in Side]: T };

/** 単語が文と時刻で重なるか。文の境目に接するだけなら重ならない。長さの無い単語は、文の開始を含み終了を含まない */
function overlaps(t: TimeSpan, seg: Segment): boolean {
  if (t.end <= t.start) return t.start >= seg.s && t.start < seg.e;
  return t.start < seg.e && t.end > seg.s;
}

/** 開始の順（同じなら左、同じ側なら元の順）に並べ、1から番号を振り直す */
function mergeOrder(sides: PerSide<readonly Segment[]>): { segment: Segment; speaker: Side }[] {
  const tagged = [
    ...sides.L.map((segment) => ({ segment, speaker: 'L' as const })),
    ...sides.R.map((segment) => ({ segment, speaker: 'R' as const })),
  ];
  const sorted = tagged.toSorted((a, b) => a.segment.s - b.segment.s);
  return sorted.map((t, k) => ({ segment: { ...t.segment, id: k + 1 }, speaker: t.speaker }));
}

/** 並びの中で、1秒以下のターンに入る文の位置 */
function shortTurns(merged: readonly { segment: Segment; speaker: Side }[]): ReadonlySet<number> {
  const marked = new Set<number>();
  let first = 0;
  for (let k = 1; k <= merged.length; k++) {
    if (k < merged.length && merged[k]!.speaker === merged[first]!.speaker) continue;
    if (merged[k - 1]!.segment.e - merged[first]!.segment.s <= BACKCHANNEL_MAX_SEC + EPS) {
      for (let j = first; j < k; j++) marked.add(j);
    }
    first = k;
  }
  return marked;
}

/**
 * 左右の文（どちらも convertRaw の結果）を1つの並びにして、通しの番号と注を付ける。
 * overlapTokens は、その側の、左右の両方に残した単語の時刻
 */
export function mergeSpeakers(
  sides: PerSide<readonly Segment[]>,
  overlapTokens: PerSide<readonly TimeSpan[]>,
): readonly SpeakerSegment[] {
  const merged = mergeOrder(sides);
  const turns = shortTurns(merged);
  return merged.map(({ segment, speaker }, k) => {
    const overlap = overlapTokens[speaker].some((t) => overlaps(t, segment));
    const notes = [overlap && OVERLAP_NOTE, turns.has(k) && BACKCHANNEL_NOTE].filter((n): n is SegmentNote => n !== false);
    return Object.freeze({ segment, speaker, notes: Object.freeze(notes) });
  });
}
