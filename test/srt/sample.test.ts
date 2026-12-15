/**
 * 手元の長い収録（55分）で、試作と TypeScript 版の出力を突き合わせる。
 * 収録の名前や中身はこのファイルに書かず、公開しない test/fixtures/golden/sample/ にだけ置く。
 * 基準は scripts/golden/make_sample_golden.sh で作る。基準のない環境では飛ばす。
 */
import { describe, expect, it } from 'vitest';
import { buildSrt } from '../../src/srt/build.js';
import { convertRaw } from '../../src/srt/convert.js';
import { applyCorrections, correctionReport } from '../../src/srt/corrections.js';
import { DEFAULT_BUILD_OPTIONS } from '../../src/srt/options.js';
import type { Segment } from '../../src/srt/sentences.js';
import { textLines } from '../../src/srt/sentences.js';
import { HAS_SAMPLE, sampleJson, sampleText, type PyDoc } from './golden.js';

const BUILDS = [
  { name: 'w20l2', width: 20, lines: 2, fps: null, fixed: false },
  { name: 'w20l1', width: 20, lines: 1, fps: null, fixed: false },
  { name: 'w13l2', width: 13, lines: 2, fps: null, fixed: false },
  { name: 'w13l1', width: 13, lines: 1, fps: null, fixed: false },
  { name: 'w16l2', width: 16, lines: 2, fps: null, fixed: false },
  { name: 'w16l1', width: 16, lines: 1, fps: null, fixed: false },
  { name: 'w24l2', width: 24, lines: 2, fps: null, fixed: false },
  { name: 'w24l1', width: 24, lines: 1, fps: null, fixed: false },
  { name: 'w20l2_fps', width: 20, lines: 2, fps: 29.97, fixed: false },
  { name: 'w20l2_fixed', width: 20, lines: 2, fps: null, fixed: true },
] as const;

/** 試作の「0:00:60.0」を、TypeScript 版と同じく分に繰り上げた形にする */
function withCarry(text: string): string {
  return text.replace(/(\d+):(\d\d):60\.0/g, (_m, h: string, m: string) => {
    const mm = Number(m) + 1;
    return mm === 60 ? `${Number(h) + 1}:00:00.0` : `${h}:${String(mm).padStart(2, '0')}:00.0`;
  });
}

describe.skipIf(!HAS_SAMPLE)('55分のサンプルで試作と一致する', () => {
  const converted = HAS_SAMPLE ? convertRaw(sampleText('cohere_raw.txt')) : null;
  const corr = HAS_SAMPLE ? sampleJson<{ corrections: never[]; review: never[] }>('corrections.json') : null;
  const fixed = converted && corr ? applyCorrections(converted.segments, corr.corrections) : null;

  it('convert：文と1字ごとの時刻が words.json と同じ', () => {
    expect(converted!.segments).toEqual(sampleJson<PyDoc>('words.json').segments);
    expect(converted!.summary + '\n').toBe(sampleText('convert_log.txt'));
  });

  it('text：番号付きの本文が text.tsv と同じ', () => {
    expect(textLines(converted!.segments)).toBe(withCarry(sampleText('text.tsv')));
  });

  it('apply：修正を当てた文・修正一覧・本文が試作と同じ', () => {
    expect(fixed!.segments).toEqual(sampleJson<PyDoc>('words_fixed.json').segments);
    const expected = sampleText('修正一覧.md');
    // 見出しの名前（収録のファイル名）は、基準の修正一覧から取る
    const name = /^# 修正一覧（(.+)）$/m.exec(expected)?.[1];
    expect(name).toBeDefined();
    const md = correctionReport({
      name: name!,
      segments: fixed!.segments,
      applied: fixed!.applied,
      rejected: fixed!.rejected,
      review: corr!.review,
    });
    expect(md).toBe(withCarry(expected));
    expect(textLines(fixed!.segments)).toBe(withCarry(sampleText('text_fixed.tsv')));
  });

  it.each(BUILDS)('build $name：SRT・組み立て時の点検・check が試作と同じ', (b) => {
    const segments: readonly Segment[] = b.fixed ? fixed!.segments : converted!.segments;
    const o = { ...DEFAULT_BUILD_OPTIONS, width: b.width, lines: b.lines, fps: b.fps };
    const res = buildSrt(segments, o);
    expect(res.srt).toBe(sampleText(`${b.name}.srt`));
    const buildLog = sampleText(`${b.name}.build_log.txt`).split('\n').slice(1).join('\n');
    expect(res.buildReport.text).toBe(buildLog);
    expect(res.check.text).toBe(sampleText(`${b.name}.check.txt`));
  });
});
