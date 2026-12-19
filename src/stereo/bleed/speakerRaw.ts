/**
 * 話者ごとの文字起こし：残す単語だけを、元と同じ形（本文の行と単語の行）で書き出す。
 * 本文の行は、元の本文（parseRaw の text）の文字のうち、残す単語に対応する字だけを残す。Cohere の句読点を残すため、
 * 本文にだけある字（句読点など）は、直前の対応した字に付ける（本文の先頭にあるものは、直後の対応した字に付ける）。
 * 本文と単語の字の対応は difflib の get_opcodes（equal は1対1、replace は長さの比で割り振る）。
 * 単語の行は、残す単語の行をそのまま順に並べる。
 */
import { getOpcodes } from '../../srt/difflib.js';
import { codePoints, PY_SPACE_CLASS, pyStrip } from '../../srt/py.js';
import { parseRaw } from '../../srt/transcript.js';
import { parseTokens } from './tokens.js';
import type { Token } from './types.js';

const SPACES = new RegExp(`[${PY_SPACE_CLASS}]+`, 'g');

/** 単語の字（parseRaw の ref）ごとの、単語の番号。字の数え方は transcript.ts と同じ（空白を除く） */
function refOwners(tokens: readonly Token[]): number[] {
  return tokens.flatMap((tok) => codePoints(tok.text.replace(SPACES, '')).map(() => tok.i));
}

/** 本文の字ごとの、対応する単語の番号。本文にだけある字は null */
function textOwners(chars: readonly string[], refChars: readonly string[], owners: readonly number[]): (number | null)[] {
  const out: (number | null)[] = chars.map(() => null);
  for (const [tag, i1, i2, j1, j2] of getOpcodes(chars, refChars)) {
    for (let k = i1; k < i2; k++) {
      if (tag === 'equal') out[k] = owners[j1 + k - i1]!;
      else if (tag === 'replace') out[k] = owners[j1 + Math.floor(((k - i1 + 0.5) * (j2 - j1)) / (i2 - i1))]!;
    }
  }
  return out;
}

/** 本文の字ごとに残すか。本文にだけある字は直前の対応した字に従い、先頭のものは直後の対応した字に従う */
function keptChars(owners: readonly (number | null)[], kept: ReadonlySet<number>): boolean[] {
  const own = owners.map((o) => (o === null ? null : kept.has(o)));
  const firstMapped = own.findIndex((x) => x !== null);
  const lead = firstMapped < 0 ? false : own[firstMapped]!;
  let prev: boolean | null = null;
  return own.map((x) => {
    if (x !== null) prev = x;
    return x ?? prev ?? lead;
  });
}

/** 本文の行が単語の行やコメントの行として読まれないように、先頭の「[」「#」（と空白）を除く */
function safeTextLine(line: string): string {
  let s = line;
  while (s !== '' && (pyStrip(s).startsWith('[') || s.startsWith('#') || pyStrip(s) !== s)) {
    s = pyStrip(s) !== s ? pyStrip(s) : codePoints(s).slice(1).join('');
  }
  return s;
}

/** raw の文字起こしから、kept の単語（番号）だけの文字起こしを作る。残す単語が無ければ '' */
export function speakerRaw(raw: string, kept: ReadonlySet<number>): string {
  const tokens = parseTokens(raw);
  const keptTokens = tokens.filter((t) => kept.has(t.i));
  if (keptTokens.length === 0) return '';
  const { text, ref } = parseRaw(raw);
  const owners = refOwners(tokens);
  if (owners.length !== ref.length) throw new Error('単語の行の字の数が合いません');
  const chars = codePoints(text);
  const keep = keptChars(textOwners(chars, ref.map((r) => r[0]), owners), kept);
  const line = safeTextLine(chars.filter((_, k) => keep[k]).join(''));
  return [...(line === '' ? [] : [line]), ...keptTokens.map((t) => t.line)].join('\n') + '\n';
}
