import { describe, expect, it } from 'vitest';
import { speakerRaw } from '../../../src/stereo/bleed/speakerRaw.js';
import { parseRaw } from '../../../src/srt/transcript.js';

/** 作った文字起こし（本文の行と単語の行） */
function raw(text: string, words: readonly (readonly [number, number, string])[]): string {
  const lines = words.map(([s, e, w]) => `[${s.toFixed(2).padStart(8)} - ${e.toFixed(2).padStart(8)}] ${w}`);
  return [text, ...lines].join('\n') + '\n';
}

const WORDS = [
  [0.0, 0.3, '今日'], [0.3, 0.4, 'は'], [0.4, 0.8, '晴れ'], [1.0, 1.3, '明日'], [1.3, 1.4, 'は'], [1.4, 1.7, '雨'],
] as const;
const RAW = raw('今日は晴れ。明日は雨。', WORDS);
const lineOf = (k: number) => RAW.split('\n')[k + 1]!;

describe('speakerRaw', () => {
  it('gives back the same transcript when every word is kept', () => {
    const out = speakerRaw(RAW, new Set([0, 1, 2, 3, 4, 5]));
    expect(parseRaw(out)).toEqual(parseRaw(RAW));
  });

  it('keeps the words of the speaker, with the punctuation after them', () => {
    expect(speakerRaw(RAW, new Set([0, 1, 2]))).toBe(['今日は晴れ。', lineOf(0), lineOf(1), lineOf(2)].join('\n') + '\n');
    expect(speakerRaw(RAW, new Set([3, 4, 5]))).toBe(['明日は雨。', lineOf(3), lineOf(4), lineOf(5)].join('\n') + '\n');
  });

  it('keeps the token lines byte for byte, in order', () => {
    const out = speakerRaw(RAW.replace(/\n/g, '\r\n'), new Set([1, 4]));
    expect(out.split('\n').slice(1, -1)).toEqual([lineOf(1), lineOf(4)]);
  });

  it('attaches a punctuation mark to the char before it, even when that word is dropped', () => {
    expect(speakerRaw(RAW, new Set([3]))).toBe(['明日', lineOf(3)].join('\n') + '\n');
    expect(speakerRaw(RAW, new Set([2, 3])).split('\n')[0]).toBe('晴れ。明日');
  });

  it('attaches leading text-only chars to the first matched char', () => {
    const r = raw('「はい」そう', [[0, 0.2, 'はい'], [0.3, 0.5, 'そう']]);
    expect(speakerRaw(r, new Set([0])).split('\n')[0]).toBe('「はい」');
    expect(speakerRaw(r, new Set([1])).split('\n')[0]).toBe('そう');
  });

  it('maps replaced chars proportionally onto the words', () => {
    const r = raw('見るかな', [[0, 0.2, 'みる'], [0.2, 0.4, 'かな']]);
    expect(speakerRaw(r, new Set([0])).split('\n')[0]).toBe('見る');
    expect(speakerRaw(r, new Set([1])).split('\n')[0]).toBe('かな');
    // 1つの置き換えが2つの単語にまたがる：本文の2字を、単語の4字に長さの比で割り振る
    const span = raw('見聞', [[0, 0.2, 'みる'], [0.2, 0.4, 'きく']]);
    expect(speakerRaw(span, new Set([0])).split('\n')[0]).toBe('見');
    expect(speakerRaw(span, new Set([1])).split('\n')[0]).toBe('聞');
  });

  it('never writes a text line that would be read as a word line or a comment', () => {
    const r = raw('あ[いう', [[0, 0.1, 'あ'], [0.1, 0.3, '[いう']]);
    const out = speakerRaw(r, new Set([1]));
    expect(out.split('\n')[0]).toBe('いう');
    expect(parseRaw(out).ref.map((x) => x[0]).join('')).toBe('[いう');
    const h = raw('あ#い', [[0, 0.1, 'あ'], [0.1, 0.3, '#い']]);
    expect(speakerRaw(h, new Set([1])).split('\n')[0]).toBe('い');
  });

  it('writes only the word lines when no text char belongs to a kept word', () => {
    const r = raw('', [[0, 0.1, 'あ'], [0.1, 0.2, 'い']]);
    const out = speakerRaw(r, new Set([1]));
    expect(parseRaw(out).text).toBe('い');
  });

  it('is empty when no word is kept, or there are no words', () => {
    expect(speakerRaw(RAW, new Set())).toBe('');
    expect(speakerRaw('本文だけ\n', new Set([0]))).toBe('');
    expect(speakerRaw('', new Set())).toBe('');
  });
});
