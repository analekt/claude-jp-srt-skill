import { describe, expect, it } from 'vitest';
import { formatTimestamp, parseTimestamp, readSrt, writeSrt } from '../../src/srt/srtFile.js';

describe('formatTimestamp', () => {
  it('ミリ秒に丸める（ちょうど半分は偶数へ）', () => {
    expect(formatTimestamp(0)).toBe('00:00:00,000');
    expect(formatTimestamp(-1)).toBe('00:00:00,000');
    expect(formatTimestamp(3723.4565)).toBe('01:02:03,456');
    expect(formatTimestamp(0.0005)).toBe('00:00:00,000');
    expect(formatTimestamp(0.0015)).toBe('00:00:00,002');
  });

  it('時刻が数でなければ、SRT に書かずに止める', () => {
    expect(() => formatTimestamp(Number.NaN)).toThrow('字幕の時刻が数ではありません');
    expect(() => formatTimestamp(Number.POSITIVE_INFINITY)).toThrow('字幕の時刻が数ではありません');
  });
});

describe('parseTimestamp', () => {
  it('「,」と「.」のどちらの区切りも読む', () => {
    expect(parseTimestamp('01:02:03,450')).toBe(3723.45);
    expect(parseTimestamp(' 00:00:03.2 ')).toBe(3.2);
  });

  it('形の合わない時刻は、理由を添えて止める', () => {
    expect(() => parseTimestamp('00:01')).toThrow(/時刻/);
    expect(() => parseTimestamp('00:00:01')).toThrow(/時刻/);
    expect(() => parseTimestamp('00:00:xx,000')).toThrow(/時刻/);
    expect(() => parseTimestamp('00:00:01,000,1')).toThrow(/時刻/);
  });
});

describe('readSrt', () => {
  it('書き出した SRT を読み戻すと同じ字幕になる', () => {
    const cues = [
      { s: 1, e: 2.5, lines: ['一行目', '二行目'] },
      { s: 3, e: 4, lines: ['三'] },
    ];
    expect(readSrt(writeSrt(cues))).toEqual(cues);
  });

  it('先頭の BOM を読み飛ばす', () => {
    expect(readSrt('﻿1\n00:00:01,000 --> 00:00:02,000\nあ\n')).toEqual([{ s: 1, e: 2, lines: ['あ'] }]);
  });

  it('時刻の行に「-->」が2つあれば止める', () => {
    expect(() => readSrt('1\n00:00:01,000 --> 00:00:02,000 --> x\nあ\n')).toThrow(/時刻の行/);
  });
});
