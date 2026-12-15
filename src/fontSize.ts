/**
 * 1行の字数から、Premiere に設定するフォントサイズの上限を出す（README の「1行の字数とフォントサイズ」）。
 * 1行の字数 ＝ floor(W × 0.9 ÷ p) なので、字数を守れる最大の p は floor(W × 0.9 ÷ 字数)。
 */

export const FHD_WIDTH = 1920;
export const UHD_WIDTH = 3840;

export interface FontSizeLimits {
  /** FHD（1920px）での上限 */
  readonly fhd: number;
  /** 4K UHD（3840px）での上限 */
  readonly uhd: number;
  /** 元の動画の横幅での上限（音声なら null） */
  readonly source: { readonly width: number; readonly px: number } | null;
}

/** 横幅 W の90%に、全角 chars 字が入る最大のフォントサイズ。小数の誤差を避けるため整数で割る */
function maxPx(width: number, chars: number): number {
  return Math.floor((width * 9) / (chars * 10));
}

export function fontSizeLimits(charsPerLine: number, sourceWidth: number | null): FontSizeLimits {
  return {
    fhd: maxPx(FHD_WIDTH, charsPerLine),
    uhd: maxPx(UHD_WIDTH, charsPerLine),
    source: sourceWidth === null ? null : { width: sourceWidth, px: maxPx(sourceWidth, charsPerLine) },
  };
}
