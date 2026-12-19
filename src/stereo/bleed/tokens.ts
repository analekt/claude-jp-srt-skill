/**
 * 文字起こし（fluidaudiocli の出力）から単語の行を読む。行の形は src/srt/transcript.ts の WORD と同じ。
 */
import { WORD } from '../../srt/transcript.js';
import type { Token } from './types.js';

/** 照合に使う文字：NFKC、小文字、句読点と空白を除いて1字ずつ */
export function normChars(text: string): string[] {
  return [...text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '')];
}

/**
 * 単語の行を出てくる順に読む。終了が開始より前なら開始にそろえる。
 * 単語の行が1つも無くてもよい（話し声の無い側。空の並びを返す）
 */
export function parseTokens(raw: string): Token[] {
  const tokens: Token[] = [];
  for (const line of raw.split(/\r\n|\r|\n/)) {
    const m = WORD.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const end = Math.max(Number(m[2]), start);
    if (Number.isNaN(start) || Number.isNaN(end)) throw new Error(`単語の行の時刻を数として読めません: ${line}`);
    const text = m[3]!;
    tokens.push(Object.freeze({ i: tokens.length, start, end, text, line, norm: Object.freeze(normChars(text)) }));
  }
  return tokens;
}
