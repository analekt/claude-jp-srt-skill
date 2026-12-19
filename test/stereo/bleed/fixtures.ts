/**
 * 声のかぶりを見分ける規則の試験に使う、合成の入力と期待値（test/fixtures/stereo/bleed/*.json）。
 * 期待値は、凍結した参照実装（filter-final）を同じ入力で動かして作った（作り方は fixture の generator を参照）。
 * 文字はどれも作った日本語、レベルは合成の値で、実際の収録から取ったものは入っていない。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Levels } from '../../../src/stereo/bleed/types.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'stereo', 'bleed');

export interface BleedFixture {
  readonly name: string;
  readonly description: string;
  readonly rawL: string;
  readonly rawR: string;
  readonly levels: Levels;
  readonly expected: {
    readonly calib: unknown;
    readonly L: readonly Record<string, unknown>[];
    readonly R: readonly Record<string, unknown>[];
    readonly tally: unknown;
  };
}

interface LevelsJson {
  readonly frameSec: number;
  readonly n: number;
  readonly L: number[];
  readonly R: number[];
}

export function loadFixture(name: string): BleedFixture {
  const json = JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')) as BleedFixture & { levels: LevelsJson };
  const lv = json.levels;
  return { ...json, levels: { frameSec: lv.frameSec, n: lv.n, L: Float64Array.from(lv.L), R: Float64Array.from(lv.R) } };
}

export const FIXTURE_NAMES: readonly string[] = readdirSync(DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -'.json'.length))
  .sort();

/** JSON に書いたときと同じ形にする（-0 は 0、undefined の項目は消え、NaN は null になる） */
export const asJson = (x: unknown): unknown => JSON.parse(JSON.stringify(x));
