/**
 * 字幕の句読点の扱い（試作には無い、cohere-srt の仕様）。
 * 字幕を組んで表示時間を決めたあと、SRT に書く直前に当てる。
 * 組むときは「、」「。」を残しているので、読点での改行や文末での分割の判断はそのまま使える。
 * 全角の句読点が半角の空白（0.5字）になるか消えるだけなので、行が1行の字数を超えることはない。
 */
import type { TimedCue } from './retime.js';

/** space：「、」「。」を半角スペースにし、行頭・行末では消す。keep：そのまま残す（試作と同じ） */
export const PUNCTUATION_MODES = ['space', 'keep'] as const;
export type PunctuationMode = (typeof PUNCTUATION_MODES)[number];

/** build_srt（サービスとツール）で指定が無いときの扱い */
export const DEFAULT_PUNCTUATION: PunctuationMode = 'space';

/** 字幕を組む層（BuildOptions）で指定が無いときの扱い。試作と同じ SRT にする */
export const PROTOTYPE_PUNCTUATION: PunctuationMode = 'keep';

/** 置き換える句読点。ASCII の「.」「,」は、略語（D.H.）や小数（1.5）を壊すので対象にしない */
const PUNCTUATION = /[、。]/g;
const SPACE_RUN = / {2,}/g;
const EDGE_SPACES = /^ +| +$/g;

/** 1行の句読点を半角スペースにし、続いた空白は1つにまとめ、行頭・行末の空白は消す */
export function spaceLine(line: string): string {
  return line.replace(PUNCTUATION, ' ').replace(SPACE_RUN, ' ').replace(EDGE_SPACES, '');
}

/** 1枚の字幕の各行に当てる。空になった行は書かない。すべての行が空になれば null */
function spaceCue(cue: TimedCue): TimedCue | null {
  const lines = cue.lines.map(spaceLine).filter((l) => l !== '');
  return lines.length === 0 ? null : { ...cue, lines };
}

/** 字幕の並びに句読点の扱いを当てる。元の並びは書き換えない */
export function applyPunctuation(cues: readonly TimedCue[], mode: PunctuationMode): readonly TimedCue[] {
  if (mode === 'keep') return cues;
  return cues.map(spaceCue).filter((c): c is TimedCue => c !== null);
}
