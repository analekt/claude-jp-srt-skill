/**
 * 試作（Python 3.13）と同じ結果を出すための、Python の数値と文字の振る舞い。
 *
 * JavaScript の標準の関数とは、次の点で結果が変わる。
 * - sum()：3.12以降は補正つきの足し算（Neumaier）。単純に足すと末尾の桁がずれる。
 * - round() と f"{x:.1f}"：ちょうど半分のときは偶数へ丸める。toFixed と Math.round は切り上げる。
 * - 文字数：コードポイントで数える。String#length は UTF-16 の単位で数える。
 * - 空白：str.isspace() の定義。正規表現の \s や trim() とは少し違う。
 */

/** Python の str.isspace() が真になる文字（Unicode 15.1） */
const PY_SPACES = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** 正規表現の文字クラスの中身。Python の \s（str のパターン）と同じ文字 */
export const PY_SPACE_CLASS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';

/** 文字列をコードポイントの配列にする（Python の list(s)） */
export function codePoints(s: string): string[] {
  return Array.from(s);
}

/** 1字が Python の空白か（str.isspace()） */
export function isPySpace(ch: string): boolean {
  const cp = ch.codePointAt(0);
  return cp !== undefined && PY_SPACES.has(cp);
}

/** Python の str.strip()（引数なし） */
export function pyStrip(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isPySpace(s[a]!)) a++;
  while (b > a && isPySpace(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** Python の max(a, b)：等しいときは先の値を返す */
export function pyMax(...xs: readonly number[]): number {
  let best = xs[0]!;
  for (let k = 1; k < xs.length; k++) if (xs[k]! > best) best = xs[k]!;
  return best;
}

/** Python の min(a, b)：等しいときは先の値を返す */
export function pyMin(...xs: readonly number[]): number {
  let best = xs[0]!;
  for (let k = 1; k < xs.length; k++) if (xs[k]! < best) best = xs[k]!;
  return best;
}

/**
 * Python 3.12以降の sum(xs)（start=0）。浮動小数点数は Neumaier の補正つきで足す。
 * CPython の builtin_sum_impl と同じ手順。
 */
export function pySum(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  let f = 0 + xs[0]!;
  let c = 0;
  for (let k = 1; k < xs.length; k++) {
    const x = xs[k]!;
    const t = f + x;
    c += Math.abs(f) >= Math.abs(x) ? f - t + x : x - t + f;
    f = t;
  }
  if (c !== 0 && Number.isFinite(c)) f += c;
  return f;
}

/** C の round()：ちょうど半分は0から遠い方へ */
function cRound(x: number): number {
  const t = Math.trunc(x);
  return Math.abs(x - t) >= 0.5 ? t + Math.sign(x) : t;
}

/** Python の round(x)：整数に丸める。ちょうど半分は偶数へ */
export function roundHalfEven(x: number): number {
  let r = cRound(x);
  if (Math.abs(x - r) === 0.5) r = 2 * cRound(x / 2);
  return r + 0;
}

/**
 * Python の f"{x:.{digits}f}"。2進数の値そのものを10進で丸める（ちょうど半分は偶数へ）。
 * 時刻・秒数・字数の表示に使う範囲（1e21未満）だけを扱う。
 */
export function formatFixed(x: number, digits: number): string {
  if (!Number.isFinite(x) || Math.abs(x) >= 1e21) throw new RangeError(`表示できない数です: ${x}`);
  const negative = x < 0 || Object.is(x, -0);
  const exact = Math.abs(x).toFixed(100);
  const [intPart, frac] = exact.split('.') as [string, string];
  const kept = BigInt(intPart + frac.slice(0, digits));
  const rounded = roundsUp(frac.slice(digits), kept) ? kept + 1n : kept;
  const s = rounded.toString().padStart(digits + 1, '0');
  const body = digits === 0 ? s : `${s.slice(0, s.length - digits)}.${s.slice(s.length - digits)}`;
  return negative ? `-${body}` : body;
}

/** 切り捨てる桁 rest を見て、kept を1つ上げるか（ちょうど半分なら kept を偶数にする） */
function roundsUp(rest: string, kept: bigint): boolean {
  const head = rest[0] ?? '0';
  if (head !== '5') return head > '5';
  if (/[1-9]/.test(rest.slice(1))) return true;
  return kept % 2n === 1n;
}

/** Python の round(x, ndigits)：10進で丸めた値に最も近い浮動小数点数 */
export function pyRound(x: number, ndigits: number): number {
  if (x === 0 || !Number.isFinite(x)) return x;
  return Number(formatFixed(x, ndigits));
}

/**
 * Python の f"{x:g}"（有効数字6桁）。字幕の字数（0.5の倍数）の表示に使う。
 * 1e-4 以上 1e6 未満だけを Python と同じに出す。
 */
export function formatG(x: number): string {
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const a = Math.abs(x);
  if (a >= 1e-4 && a < 1e6) return String(Number(x.toPrecision(6)));
  return String(x);
}
