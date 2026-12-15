import { describe, expect, it } from 'vitest';
import { fontSizeLimits } from '../src/fontSize.js';

describe('fontSizeLimits（1行の字数から、Premiere に設定するフォントサイズの上限を出す）', () => {
  it.each([
    [13, 132, 265],
    [16, 108, 216],
    [20, 86, 172],
    [24, 72, 144],
  ])('%i字なら FHD で %ipx、4K で %ipx（README の表と同じ）', (chars, fhd, uhd) => {
    expect(fontSizeLimits(chars, null)).toEqual({ fhd, uhd, source: null });
  });

  it('動画なら、実際の横幅での上限も出す', () => {
    expect(fontSizeLimits(20, 1280).source).toEqual({ width: 1280, px: 57 });
  });

  it('割り切れるときに、小数の誤差で1px小さくならない', () => {
    // 1920×0.9÷24＝72 ちょうど
    expect(fontSizeLimits(24, 1920).source).toEqual({ width: 1920, px: 72 });
    expect(fontSizeLimits(0.9, 1000).source?.px).toBe(1000);
  });

  it('半角を0.5字と数えた字数（20.5字など）でも計算できる', () => {
    expect(fontSizeLimits(20.5, null).fhd).toBe(84);
  });
});
