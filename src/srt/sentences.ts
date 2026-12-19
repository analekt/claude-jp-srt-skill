/**
 * 文への区切りと、文ごとの時刻付きの単語（cohere2words.py の split_sentences・to_segment・seg_chars・fmt）。
 * 1文が jsub の segment 1つに当たる。
 */
import { CLOSE, type Span } from './align.js';
import { codePoints, formatFixed, pyMax, pyRound, pyStrip } from './py.js';
import type { TimedChar } from './transcript.js';

export interface Word {
  readonly w: string;
  readonly s: number;
  readonly e: number;
}

/** 番号付きの文。words の w は1字（英単語の間の空白は次の字の頭に付く） */
export interface Segment {
  readonly id: number;
  readonly s: number;
  readonly e: number;
  readonly text: string;
  readonly words: readonly Word[];
}

/** 文を終える記号（cohere2words.py の SENT_END。jsub.py のものとは別） */
const SENT_END = new Set('。！？!?');

function endsSentence(cur: readonly TimedChar[]): boolean {
  let k = cur.length - 1;
  while (k >= 0 && CLOSE.has(cur[k]![0]) && !SENT_END.has(cur[k]![0])) k--;
  return k >= 0 && SENT_END.has(cur[k]![0]);
}

/** 前後の半角空白を除く */
function trimSpaces(ch: readonly TimedChar[]): readonly TimedChar[] {
  let a = 0;
  let b = ch.length;
  while (a < b && ch[a]![0] === ' ') a++;
  while (b > a && ch[b - 1]![0] === ' ') b--;
  return ch.slice(a, b);
}

/** 句点（。！？）と、gap 秒以上の間で文に区切る。記号の直前では切らない */
export function splitSentences(text: string, times: readonly Span[], gap = 0.8): TimedChar[][] {
  const chars = codePoints(text);
  const sents: TimedChar[][] = [];
  let cur: TimedChar[] = [];
  chars.forEach((c, k) => {
    const [s, e] = times[k]!;
    const last = cur[cur.length - 1];
    if (last && s - last[2] >= gap && !CLOSE.has(c)) {
      sents.push(cur);
      cur = [];
    }
    cur.push([c, s, e]);
    const nxt = chars[k + 1] ?? '';
    if (endsSentence(cur) && !CLOSE.has(nxt)) {
      sents.push(cur);
      cur = [];
    }
  });
  if (cur.length > 0) sents.push(cur);
  return sents.map((ch) => [...trimSpaces(ch)]).filter((ch) => ch.length > 0);
}

/** [文字, 開始, 終了] の並び → 文。空白は次の文字の頭に付ける（jsub が英単語の間の空白として戻す） */
export function toSegment(chars: readonly TimedChar[], id: number): Segment {
  const words: Word[] = [];
  let pend = '';
  for (const [c, s, e] of chars) {
    if (c === ' ') {
      pend = ' ';
      continue;
    }
    words.push({ w: pend + c, s: pyRound(s, 3), e: pyRound(pyMax(e, s + 0.01), 3) });
    pend = '';
  }
  const first = words[0];
  const last = words[words.length - 1];
  if (!first || !last) throw new Error(`文${id}が空なので、字幕の文を作れません`);
  const text = pyStrip(chars.map((c) => c[0]).join(''));
  return { id, s: first.s, e: last.e, text, words };
}

/** 文 → [文字, 開始, 終了] の並び（空白も1字として戻す） */
export function segChars(seg: Segment): TimedChar[] {
  const out: TimedChar[] = [];
  for (const w of seg.words) {
    let t = w.w;
    if (t.startsWith(' ')) {
      out.push([' ', w.s, w.s]);
      t = t.slice(1);
    }
    const cps = codePoints(t);
    const n = Math.max(cps.length, 1);
    cps.forEach((c, k) => out.push([c, w.s + ((w.e - w.s) * k) / n, w.s + ((w.e - w.s) * (k + 1)) / n]));
  }
  return out;
}

/**
 * 秒 → 「時:分:秒.1桁」（cohere2words.py の fmt）。
 * 試作は 59.97 秒を「0:00:60.0」と出していた。ここでは先に0.1秒に丸めてから分に繰り上げる。
 */
export function formatClock(t: number): string {
  const tenths = Number(formatFixed(Math.max(t, 0), 1).replace('.', ''));
  const h = Math.floor(tenths / 36000);
  const m = Math.floor((tenths % 36000) / 600);
  const s10 = tenths % 600;
  return `${h}:${String(m).padStart(2, '0')}:${String(Math.floor(s10 / 10)).padStart(2, '0')}.${s10 % 10}`;
}

/** 番号付きの文を「番号<TAB>開始<TAB>終了<TAB>本文」の行にする（cohere2words.py の text） */
export function textLines(segments: readonly Segment[]): string {
  return segments.map((s) => `${s.id}\t${formatClock(s.s)}\t${formatClock(s.e)}\t${s.text}\n`).join('');
}

/** 話者ごとに分けたジョブの1文（話者と注を添えたもの） */
export interface SpeakerLine {
  readonly segment: Segment;
  /** 話者（L＝左、R＝右） */
  readonly speaker: string;
  /** 注（「かぶり?」「あいづち?」など） */
  readonly notes: readonly string[];
}

/** 話者ごとに分けたジョブの文を「番号<TAB>話者<TAB>開始<TAB>終了<TAB>本文<TAB>注」の行にする。注は「、」でつなぐ */
export function speakerTextLines(lines: readonly SpeakerLine[]): string {
  return lines
    .map(({ segment: s, speaker, notes }) => `${s.id}\t${speaker}\t${formatClock(s.s)}\t${formatClock(s.e)}\t${s.text}\t${notes.join('、')}\n`)
    .join('');
}
