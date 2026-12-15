/**
 * fluidaudiocli の出力 → 番号付きの文（cohere2words.py の convert）。
 * 本文の行を正として、単語の行の時刻を1字ずつ対応させ、文ごとに番号を振る。
 */
import { alignTimes, matchRatio } from './align.js';
import { codePoints, formatFixed } from './py.js';
import { splitSentences, toSegment, type Segment } from './sentences.js';
import { parseRaw } from './transcript.js';

/** この秒数以上の間で文を区切る */
export const SENTENCE_GAP = 0.8;

export interface Converted {
  readonly segments: readonly Segment[];
  /** 「本文 N字 / 単語の行の文字 N / 一致 N% / 文 N」（試作の convert の報告と同じ形） */
  readonly summary: string;
}

export function convertRaw(raw: string, gap = SENTENCE_GAP): Converted {
  const { text, ref } = parseRaw(raw);
  const times = alignTimes(text, ref);
  const segments = splitSentences(text, times, gap).map((ch, i) => toSegment(ch, i + 1));
  const ratio = formatFixed(matchRatio(text, ref) * 100, 1);
  const summary = `本文 ${codePoints(text).length}字 / 単語の行の文字 ${ref.length} / 一致 ${ratio}% / 文 ${segments.length}`;
  return { segments, summary };
}
