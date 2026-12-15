/**
 * SRT の書き出しと読み込み（jsub.py の ts・parse_ts・write_srt・read_srt）。
 * 読み込みは、書き出した SRT を check するために使う（時刻はミリ秒に丸まる）。
 */
import { PY_SPACE_CLASS, pyStrip, roundHalfEven } from './py.js';
import type { TimedCue } from './retime.js';

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

/** 秒 → 「00:00:00,000」 */
export function formatTimestamp(t: number): string {
  if (!Number.isFinite(t)) throw new Error(`字幕の時刻が数ではありません: ${t}`);
  let ms = roundHalfEven(Math.max(t, 0) * 1000);
  const h = Math.floor(ms / 3600000);
  ms -= h * 3600000;
  const m = Math.floor(ms / 60000);
  ms -= m * 60000;
  const s = Math.floor(ms / 1000);
  ms -= s * 1000;
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms, 3)}`;
}

function parseInteger(s: string, whole: string): number {
  if (!/^[+-]?[0-9]+$/.test(pyStrip(s))) throw new Error(`SRT の時刻を読めません: ${whole}`);
  return Number(pyStrip(s));
}

/** 「00:00:00,000」（「.」区切りや、ミリ秒の桁が少ないものも読む）→ 秒 */
export function parseTimestamp(s: string): number {
  const parts = pyStrip(s).replaceAll('.', ',').split(':');
  if (parts.length !== 3) throw new Error(`SRT の時刻を読めません: ${s}`);
  const [h, m, rest] = parts as [string, string, string];
  const secMs = rest.split(',');
  if (secMs.length !== 2) throw new Error(`SRT の時刻を読めません: ${s}`);
  const ms = parseInteger(secMs[1]!.padEnd(3, '0').slice(0, 3), s);
  return parseInteger(h, s) * 3600 + parseInteger(m, s) * 60 + parseInteger(secMs[0]!, s) + ms / 1000;
}

export function writeSrt(cues: readonly TimedCue[]): string {
  return cues
    .map((c, i) => `${i + 1}\n${formatTimestamp(c.s)} --> ${formatTimestamp(c.e)}\n${c.lines.join('\n')}\n\n`)
    .join('');
}

const BLOCK_SEP = new RegExp(`\\n[${PY_SPACE_CLASS}]*\\n`);
const SPACES = new RegExp(`[${PY_SPACE_CLASS}]+`);

function readBlock(block: string): TimedCue | null {
  const ls = block.split('\n');
  const k = ls.findIndex((l) => l.includes('-->'));
  if (k < 0) return null;
  const arrow = ls[k]!.split('-->');
  if (arrow.length !== 2) throw new Error(`SRT の時刻の行を読めません: ${ls[k]}`);
  const end = pyStrip(arrow[1]!).split(SPACES)[0] ?? '';
  return {
    s: parseTimestamp(arrow[0]!),
    e: parseTimestamp(end),
    lines: ls.slice(k + 1).filter((l) => pyStrip(l) !== ''),
  };
}

export function readSrt(text: string): TimedCue[] {
  const txt = text.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
  return pyStrip(txt)
    .split(BLOCK_SEP)
    .map(readBlock)
    .filter((c): c is TimedCue => c !== null);
}
