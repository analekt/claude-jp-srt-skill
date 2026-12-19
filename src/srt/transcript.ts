/**
 * fluidaudiocli（Cohere Transcribe）の出力を読む（cohere2words.py の parse_raw と normalize_text）。
 * 出力は、本文の行と「[ 開始 - 終了] 単語」の行からなる。
 */
import { codePoints, isPySpace, PY_SPACE_CLASS, pyMax, pyStrip } from './py.js';

/** [文字, 開始, 終了] */
export type TimedChar = readonly [string, number, number];

const S = `[${PY_SPACE_CLASS}]`;
/** 単語の行。数字は ASCII だけを数字とみなす（fluidaudiocli は ASCII で出す） */
export const WORD = new RegExp(`^${S}*\\[${S}*([0-9.]+)${S}*-${S}*([0-9.]+)${S}*\\]${S}?([^]*)$`);
const SPACES = new RegExp(`${S}+`, 'g');
const ALNUM = /^[A-Za-z0-9]$/;

/** 空白は英数字に挟まれたものだけ1つ残し、ほかは消す */
export function normalizeText(s: string): string {
  const chars = codePoints(pyStrip(s));
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    if (!isPySpace(chars[i]!)) {
      out.push(chars[i]!);
      i++;
      continue;
    }
    let j = i;
    while (j < chars.length && isPySpace(chars[j]!)) j++;
    const last = out[out.length - 1];
    if (last !== undefined && ALNUM.test(last) && j < chars.length && ALNUM.test(chars[j]!)) out.push(' ');
    i = j;
  }
  return out.join('');
}

function parseTime(s: string, line: string): number {
  const n = Number(s);
  if (Number.isNaN(n)) throw new Error(`単語の行の時刻を数として読めません: ${line}`);
  return n;
}

/** 単語の行の文字を、空白を除いて1字ずつに分け、時間を均等に割り振る */
function wordChars(m: RegExpExecArray, line: string): TimedChar[] {
  const t = codePoints(m[3]!.replace(SPACES, ''));
  const s = parseTime(m[1]!, line);
  const e0 = parseTime(m[2]!, line);
  const e = pyMax(e0, s);
  return t.map((c, k) => [c, s + ((e - s) * k) / t.length, s + ((e - s) * (k + 1)) / t.length] as const);
}

function isTextLine(line: string): boolean {
  return pyStrip(line) !== '' && !pyStrip(line).startsWith('[') && !line.startsWith('#');
}

/** 出力全体 → 本文と、単語の行の1字ごとの時刻 */
export function parseRaw(raw: string): { text: string; ref: TimedChar[] } {
  const ref: TimedChar[] = [];
  const lines: string[] = [];
  for (const line of raw.split(/\r\n|\r|\n/)) {
    const m = WORD.exec(line);
    if (m) ref.push(...wordChars(m, line));
    else if (isTextLine(line)) lines.push(pyStrip(line));
  }
  const text = normalizeText(lines.join(' ')) || ref.map((r) => r[0]).join('');
  return { text, ref };
}
