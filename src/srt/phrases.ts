/**
 * 文 → 文節の並び（jsub.py の chars_from_words・split_long・phrases_of・build_phrases）。
 * 文節ごとに、後ろの切れ目の強さ（brk）を決める。
 */
import { parseJapanese, type PhraseParser } from './budoux.js';
import type { BuildOptions } from './options.js';
import { codePoints, isPySpace, PY_SPACE_CLASS, pyMax, pyStrip } from './py.js';
import type { TimedChar } from './transcript.js';
import { charWidth, textWidth } from './width.js';

/** この文節の後ろの切れ目の強さ */
export type BreakKind = 'hard' | 'sent' | 'seg' | 'pause' | 'comma' | 'none' | 'glue';

export interface Phrase {
  readonly text: string;
  readonly s: number;
  readonly e: number;
  readonly w: number;
  readonly brk: BreakKind;
}

/** 文の時刻付きの単語（jsub の segment） */
export interface WordsSegment {
  readonly s: number;
  readonly e: number;
  readonly text: string;
  readonly words?: readonly { readonly w: string; readonly s: number; readonly e: number }[];
}

export const NO_LINE_START = new Set(
  '、。，．,.)）」』】〕〉》］]｝}ー―‐〜～…‥・：；:;!?！？ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ々ゝゞヽヾ',
);
export const NO_LINE_END = new Set('(（「『【〔〈《［[｛{');
const SENT_END = new Set('。．.!?！？');
const COMMA = new Set('、，,');
/** 直後で改行・分割したくない文節（連体詞など。後ろの名詞と離れると読みにくい） */
const GLUE = new Set(['この', 'その', 'あの', 'どの', 'こんな', 'そんな', 'あんな', 'どんな', 'ある', '同じ', 'いわゆる', '約', '各', '全', '第']);

const SPACES = new RegExp(`[${PY_SPACE_CLASS}]+`, 'g');
const ALNUM_SPACE_ALNUM = new RegExp(`[A-Za-z0-9][${PY_SPACE_CLASS}]+[A-Za-z0-9]`);
const ALNUM = /^[A-Za-z0-9]/;

/** 単語の文字（英単語の間の空白だけを残す） */
function wordText(w: string): string {
  return ALNUM_SPACE_ALNUM.test(w) ? pyStrip(w) : w.replace(SPACES, '');
}

function segmentChars(seg: WordsSegment): TimedChar[] {
  const words = seg.words && seg.words.length > 0 ? seg.words : [{ w: seg.text, s: seg.s, e: seg.e }];
  const chars: TimedChar[] = [];
  for (const w of words) {
    let t = wordText(w.w);
    if (!t) continue;
    const prev = chars[chars.length - 1];
    if (prev && ALNUM.test(t) && ALNUM.test(prev[0]) && isPySpace(codePoints(w.w)[0] ?? '')) t = ' ' + t;
    const s = w.s;
    const e = pyMax(w.e, w.s + 0.01);
    const cps = codePoints(t);
    cps.forEach((c, i) => chars.push([c, s + ((e - s) * i) / cps.length, s + ((e - s) * (i + 1)) / cps.length]));
  }
  return chars;
}

/** 文ごとの1字ずつの時刻（空の文は除く） */
export function charsFromWords(segments: readonly WordsSegment[]): TimedChar[][] {
  return segments.map(segmentChars).filter((b) => b.length > 0);
}

function charsText(seg: readonly TimedChar[]): string {
  return seg.map((c) => c[0]).join('');
}

/** 1行に収まらない文節を、禁則を守りつつ文字単位で割る */
export function splitLong(seg0: readonly TimedChar[], maxw: number): TimedChar[][] {
  const res: TimedChar[][] = [];
  let seg = seg0;
  while (textWidth(charsText(seg)) > maxw) {
    let acc = 0.0;
    let k = 0;
    while (k < seg.length && acc + charWidth(seg[k]![0]) <= maxw) acc += charWidth(seg[k++]![0]);
    if (k === 0) throw new Error(`1行の幅（${maxw}字）に1字も入りません`);
    while (k > 1 && (NO_LINE_START.has(seg[k]![0]) || NO_LINE_END.has(seg[k - 1]![0]))) k--;
    res.push(seg.slice(0, k));
    seg = seg.slice(k);
  }
  if (seg.length > 0) res.push([...seg]);
  return res;
}

function phrasesOf(chars: readonly TimedChar[], parse: PhraseParser, maxw: number): TimedChar[][] {
  const out: TimedChar[][] = [];
  let i = 0;
  for (const p of parse(charsText(chars))) {
    const n = codePoints(p).length;
    out.push(...splitLong(chars.slice(i, i + n), maxw));
    i += n;
  }
  return out;
}

function makePhrase(chars: readonly TimedChar[], brk: BreakKind): Phrase {
  const text = charsText(chars);
  return { text, s: chars[0]![1], e: chars[chars.length - 1]![2], w: textWidth(text), brk };
}

/** 文の最後の文節の切れ目：次の文までの間で決める */
function lastBreak(last: string, gap: number, o: BuildOptions): BreakKind {
  if (gap >= o.hardGap) return 'hard';
  return SENT_END.has(last) || gap >= o.softGap ? 'sent' : 'seg';
}

/** 文の途中の文節の切れ目 */
function innerBreak(seg: readonly TimedChar[], gap: number, o: BuildOptions): BreakKind {
  const last = seg[seg.length - 1]![0];
  if (gap >= o.hardGap) return 'hard';
  if (SENT_END.has(last)) return 'sent';
  if (gap >= o.softGap) return 'pause';
  if (COMMA.has(last)) return 'comma';
  if (GLUE.has(charsText(seg))) return 'glue';
  return 'none';
}

export function buildPhrases(
  blocks: readonly (readonly TimedChar[])[],
  o: BuildOptions,
  parse: PhraseParser = parseJapanese,
): Phrase[] {
  const phs: Phrase[] = [];
  blocks.forEach((chars, bi) => {
    const raw = phrasesOf(chars, parse, o.width);
    raw.forEach((seg, j) => {
      const end = seg[seg.length - 1]!;
      if (j === raw.length - 1) {
        const nxt = bi + 1 < blocks.length ? blocks[bi + 1]![0]![1] : Infinity;
        phs.push(makePhrase(seg, lastBreak(end[0], nxt - end[2], o)));
      } else {
        phs.push(makePhrase(seg, innerBreak(seg, raw[j + 1]![0]![1] - end[2], o)));
      }
    });
  });
  return phs;
}
