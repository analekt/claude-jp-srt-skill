/**
 * 字幕の点検（jsub.py の report）。行数・行の長さ・禁則・表示時間・読む速さ・重なりを見る。
 */
import type { BuildOptions } from './options.js';
import { NO_LINE_END, NO_LINE_START } from './phrases.js';
import { codePoints, formatFixed, formatG } from './py.js';
import type { TimedCue } from './retime.js';
import { textWidth } from './width.js';

/** 出す問題の行の上限（試作と同じ） */
const MAX_LISTED = 200;

export interface CheckResult {
  /** 「字幕 N枚 / 2行の字幕 N枚 / 最長行 N字 / 問題 N件」 */
  readonly summary: string;
  readonly issues: readonly string[];
  /** 試作の出力と同じ形の全文（要約の行と、先頭200件の問題） */
  readonly text: string;
}

function lineIssues(no: number, l: string, o: BuildOptions): string[] {
  const out: string[] = [];
  const cps = codePoints(l);
  const w = textWidth(l);
  if (w > o.width) out.push(`#${no} 行長超過 ${formatG(w)}字: ${l}`);
  if (NO_LINE_START.has(cps[0] ?? '')) out.push(`#${no} 行頭禁則: ${l}`);
  if (NO_LINE_END.has(cps[cps.length - 1] ?? '')) out.push(`#${no} 行末禁則: ${l}`);
  return out;
}

function cueIssues(cues: readonly TimedCue[], k: number, o: BuildOptions): string[] {
  const c = cues[k]!;
  const no = k + 1;
  const d = c.e - c.s;
  const n = c.lines.reduce((acc, l) => acc + codePoints(l).length, 0);
  const out: string[] = [];
  if (c.lines.length > o.lines) out.push(`#${no} 行数超過 ${c.lines.length}行`);
  for (const l of c.lines) out.push(...lineIssues(no, l, o));
  if (d < o.minDur - 0.05) out.push(`#${no} 表示${formatFixed(d, 2)}s（短い）`);
  if (d > 0 && n / d > o.maxCps) out.push(`#${no} ${formatFixed(n / d, 1)}字/秒（速い）`);
  const next = cues[k + 1];
  if (next && c.e > next.s + 1e-3) out.push(`#${no} 次と重なり`);
  return out;
}

export function checkReport(cues: readonly TimedCue[], o: BuildOptions): CheckResult {
  const issues = cues.flatMap((_, k) => cueIssues(cues, k, o));
  const widths = cues.flatMap((c) => c.lines.map(textWidth));
  const twoLine = cues.filter((c) => c.lines.length > 1).length;
  const longest = widths.reduce((a, b) => (b > a ? b : a), 0);
  const summary = `字幕 ${cues.length}枚 / 2行の字幕 ${twoLine}枚 / 最長行 ${formatG(longest)}字 / 問題 ${issues.length}件`;
  const listed = issues.slice(0, MAX_LISTED).map((x) => `  ${x}\n`);
  return { summary, issues, text: `${summary}\n${listed.join('')}` };
}
