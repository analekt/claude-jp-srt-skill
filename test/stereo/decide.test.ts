import { describe, expect, it } from 'vitest';
import { decideSplit } from '../../src/stereo/decide.js';
import type { StereoInspection } from '../../src/stereo/inspect.js';
import { MIXED_WARNING, stereoReason } from '../../src/stereo/messages.js';

const inspection = (
  verdict: StereoInspection['verdict'], extra: Partial<StereoInspection> = {},
): StereoInspection => ({ verdict, channels: 2, windows: 3, metrics: null, silentSides: [], ...extra });

const TWO = inspection('two_speakers');
const MIXED = inspection('mixed_stereo');
const DUAL = inspection('dual_mono');
const RIGHT_SILENT = inspection('one_side_silent', { silentSides: ['R'] });
const MONO = inspection('not_stereo', { channels: 1, windows: 0 });

const errorOf = (f: () => unknown): { code?: string; message?: string } => {
  try {
    f();
  } catch (e) {
    return e as { code?: string; message?: string };
  }
  throw new Error('例外になりませんでした');
};

describe('decideSplit: split を省いたとき（頼まれていない）', () => {
  it('左右に1人ずつの2人の収録なら、始めずに聞く', () => {
    expect(decideSplit(undefined, TWO)).toEqual({
      kind: 'propose', stereo: { verdict: 'two_speakers', reason: stereoReason(TWO), warning: null },
    });
  });

  it.each([MIXED, DUAL, RIGHT_SILENT, MONO])('$verdict なら、今までどおり分けずに進める（聞かない）', (i) => {
    expect(decideSplit(undefined, i)).toEqual({ kind: 'run', split: 'none', stereo: null });
  });

  it('左右を調べられなかったときも、分けずに進める', () => {
    expect(decideSplit(undefined, null)).toEqual({ kind: 'run', split: 'none', stereo: null });
  });
});

describe('decideSplit: split: "none"', () => {
  it('判定によらず、分けずに進める', () => {
    expect(decideSplit('none', null)).toEqual({ kind: 'run', split: 'none', stereo: null });
    expect(decideSplit('none', TWO)).toEqual({ kind: 'run', split: 'none', stereo: null });
  });
});

describe('decideSplit: split: "left_right"（頼まれた）', () => {
  it('2人の収録なら、注意なしで分ける', () => {
    expect(decideSplit('left_right', TWO)).toEqual({
      kind: 'run', split: 'left_right', stereo: { verdict: 'two_speakers', reason: stereoReason(TWO), warning: null },
    });
  });

  it('左右の分かれ方がはっきりしなければ、「うまく分けられないかもしれません」と添えて分ける', () => {
    const d = decideSplit('left_right', MIXED);
    expect(d).toEqual({
      kind: 'run', split: 'left_right', stereo: { verdict: 'mixed_stereo', reason: stereoReason(MIXED), warning: MIXED_WARNING },
    });
    expect(MIXED_WARNING).toContain('うまく分けられないかもしれません');
  });

  it('左右がほぼ同じ音なら not_two_speakers で、理由と1つのSRTにする呼び方を伝える', () => {
    const e = errorOf(() => decideSplit('left_right', DUAL));
    expect(e.code).toBe('not_two_speakers');
    expect(e.message).toContain('ほぼ同じ音');
    expect(e.message).toContain('split を "none"');
  });

  it.each([
    [['R'], '右には話し声が入っていない'],
    [['L'], '左には話し声が入っていない'],
    [['L', 'R'], '左右とも話し声が入っていない'],
  ] as const)('片側に話し声が無い（%j）なら not_two_speakers で、どちらの側かを伝える', (silentSides, text) => {
    const e = errorOf(() => decideSplit('left_right', inspection('one_side_silent', { silentSides })));
    expect(e.code).toBe('not_two_speakers');
    expect(e.message).toContain(text);
    // 一定のハムやタイムコードだけの側も同じ判定になるので、「無音」と言い切らない
    expect(e.message).toContain('無音か、ほぼ一定の雑音だけです');
  });

  it.each([
    [1, 'モノラル（1チャンネル）'],
    [6, '6チャンネル'],
    [null, 'チャンネル数が分かりません'],
  ] as const)('ステレオでなければ not_stereo で、チャンネル数（%s）を伝える', (channels, text) => {
    const e = errorOf(() => decideSplit('left_right', inspection('not_stereo', { channels, windows: 0 })));
    expect(e.code).toBe('not_stereo');
    expect(e.message).toContain(text);
    expect(e.message).toContain('split を "none"');
  });

  it('左右を調べられなかったときは unsupported_format（分けずに進めることはしない）', () => {
    expect(errorOf(() => decideSplit('left_right', null)).code).toBe('unsupported_format');
  });
});

describe('stereoReason', () => {
  it('判定ごとに、ユーザーに伝えられる短い理由を返す', () => {
    expect(stereoReason(TWO)).toContain('左と右');
    expect(stereoReason(MIXED)).toContain('はっきり分かれていません');
    expect(stereoReason(inspection('one_side_silent'))).toContain('片側には話し声が入っていない');
  });
});
