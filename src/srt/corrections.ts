/**
 * Claude の修正（誤変換・脱字）を文に当て、直した文に時刻を付け直す（cohere2words.py の apply）。
 *
 * 試作から変えたところ：
 * - 直すと文が空になる修正は当てずに返す（試作では止まっていた）
 * - 修正一覧の表の中の「|」と改行は、表が崩れないように書き換える
 */
import { alignTimes } from './align.js';
import { codePoints } from './py.js';
import { formatClock, segChars, toSegment, type Segment } from './sentences.js';
import { normalizeText, type TimedChar } from './transcript.js';

/** 修正の指定。before・after が無いときは、試作と同じく空の文字列として扱う */
export interface Correction {
  readonly id: number;
  readonly before?: string;
  readonly after?: string;
  readonly note?: string;
}

export interface RejectedCorrection extends Correction {
  readonly reason: string;
}

export interface ReviewItem {
  readonly id: number;
  readonly text: string;
  readonly note?: string;
}

export interface Applied {
  readonly segments: readonly Segment[];
  readonly applied: readonly Correction[];
  readonly rejected: readonly RejectedCorrection[];
}

/** 重ならない出現の数（Python の str.count） */
function countOf(s: string, sub: string): number {
  let n = 0;
  for (let p = s.indexOf(sub); p !== -1; p = s.indexOf(sub, p + sub.length)) n++;
  return n;
}

/** 1つの修正を確かめる。当てられないなら理由を返す */
function rejectReason(text: string | undefined, c: Correction): string | null {
  if (text === undefined) return 'その番号の文がない';
  const cnt = c.before ? countOf(text, c.before) : 0;
  if (cnt === 0) return '修正前の文字列が見つからない';
  if (cnt !== 1) return `修正前の文字列が${cnt}か所ある`;
  if (normalizeText(replaceOnce(text, c)) === '') return '直すと文が空になる';
  return null;
}

function replaceOnce(text: string, c: Correction): string {
  const before = c.before ?? '';
  const p = text.indexOf(before);
  return text.slice(0, p) + (c.after ?? '') + text.slice(p + before.length);
}

/** 直した文に、元の文の時刻付きの文字列から時刻を付け直す */
function realign(seg: Segment, newText: string): Segment {
  const text = normalizeText(newText);
  const times = alignTimes(text, segChars(seg));
  const chars: TimedChar[] = codePoints(text).map((c, k) => [c, times[k]![0], times[k]![1]]);
  return toSegment(chars, seg.id);
}

/** 修正を順に当てる。修正前の文字列がその文にちょうど1か所あるときだけ置き換える */
export function applyCorrections(segments: readonly Segment[], corrections: readonly Correction[]): Applied {
  const texts = new Map(segments.map((s) => [s.id, s.text] as const));
  const applied: Correction[] = [];
  const rejected: RejectedCorrection[] = [];
  for (const c of corrections) {
    const text = texts.get(c.id);
    const reason = rejectReason(text, c);
    if (reason !== null) {
      rejected.push({ ...c, reason });
      continue;
    }
    texts.set(c.id, replaceOnce(text!, c));
    applied.push(c);
  }
  const fixed = segments.map((seg) => {
    const t = texts.get(seg.id)!;
    return t === seg.text ? seg : realign(seg, t);
  });
  return { segments: fixed, applied, rejected };
}

export interface ReportInput {
  /** 一覧の見出しに出す名前（元のファイル名） */
  readonly name: string;
  /** 修正を当てた後の文 */
  readonly segments: readonly Segment[];
  readonly applied: readonly Correction[];
  readonly rejected: readonly RejectedCorrection[];
  readonly review: readonly ReviewItem[];
}

/** 表の1マス。「|」と改行で表が崩れないようにする */
function cell(s: string | number | undefined): string {
  return String(s ?? '')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\|/g, '\\|');
}

/** その文の中で s が出てくる時刻（見つからなければ文の頭） */
function whenIn(byId: ReadonlyMap<number, Segment>, id: number, s: string): string {
  const seg = byId.get(id);
  if (!seg) return '-';
  const chars = segChars(seg);
  const flat = chars.map((c) => c[0]).join('');
  const at = s ? flat.indexOf(s) : -1;
  const p = at >= 0 ? codePoints(flat.slice(0, at)).length : -1;
  return formatClock(p >= 0 ? chars[p]![1] : seg.s);
}

/** 修正一覧（Markdown）。試作の --report と同じ形 */
export function correctionReport(r: ReportInput): string {
  const byId = new Map(r.segments.map((s) => [s.id, s] as const));
  const lines = [
    `# 修正一覧（${r.name}）`,
    '',
    `## 直した箇所（${r.applied.length}件）`,
    '',
    '| 時刻 | 文 | 修正前 | 修正後 | 理由 |',
    '| --- | --- | --- | --- | --- |',
    ...r.applied.map(
      (c) => `| ${whenIn(byId, c.id, c.after ?? '')} | ${c.id} | ${cell(c.before)} | ${cell(c.after)} | ${cell(c.note)} |`,
    ),
    '',
    `## 要確認（${r.review.length}件）`,
    '',
    '| 時刻 | 文 | 箇所 | メモ |',
    '| --- | --- | --- | --- |',
    ...r.review.map((v) => `| ${whenIn(byId, v.id, v.text)} | ${v.id} | ${cell(v.text)} | ${cell(v.note)} |`),
  ];
  if (r.rejected.length > 0) {
    lines.push(
      '',
      `## 適用できなかった修正（${r.rejected.length}件）`,
      '',
      '| 文 | 修正前 | 修正後 | 理由 |',
      '| --- | --- | --- | --- |',
      ...r.rejected.map((c) => `| ${c.id} | ${cell(c.before)} | ${cell(c.after)} | ${c.reason} |`),
    );
  }
  return lines.join('\n') + '\n';
}
