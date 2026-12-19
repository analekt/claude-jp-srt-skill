import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createStereoPowerStream, hasNonFinite, levelsFromPowers, LEVEL_SETTINGS, readLevels, smoothToDb, stereoFramePowers, writeLevels,
  type Levels,
} from '../../src/stereo/levels.js';
import { makeTmpDir, removeDir } from '../helpers.js';

const FRAME = LEVEL_SETTINGS.frameLen;

let dir: string;
beforeEach(async () => { dir = await makeTmpDir(); });
afterEach(() => removeDir(dir));

/** 10*log10(max(p, 1e-10))（凍結した規則と同じ式） */
const db = (p: number) => 10 * Math.log10(Math.max(p, 1e-10));

/** 左右に交互に並べたステレオの標本（フレームごとに一定の大きさ） */
function interleaved(left: readonly number[], right: readonly number[]): Float32Array {
  const frames = Math.min(left.length, right.length);
  const out = new Float32Array(frames * FRAME * 2);
  for (let f = 0; f < frames; f += 1) {
    for (let i = 0; i < FRAME; i += 1) {
      out[(f * FRAME + i) * 2] = left[f]!;
      out[(f * FRAME + i) * 2 + 1] = right[f]!;
    }
  }
  return out;
}

const bytesOf = (s: Float32Array) => Buffer.from(s.buffer, s.byteOffset, s.byteLength);

/** 決まった乱れのある材料（同じ値の繰り返しでは、足す順の違いが見えない） */
function wobbly(frames: number): Float32Array {
  const out = new Float32Array(frames * FRAME * 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Math.sin(i / 37) * 0.3 * (1 + (i % 5)) * (i % 2 === 0 ? 1 : 0.2);
  return out;
}

/** 凍結した規則（levels.mjs の addFramePower）をそのまま写したもの。くらべる相手 */
function frozenPower(s: Float32Array, ch: number): number[] {
  const n = Math.floor(s.length / 2 / FRAME);
  return Array.from({ length: n }, (_, f) => {
    let acc = 0;
    const base = f * FRAME * 2 + ch;
    for (let i = 0; i < FRAME; i += 1) {
      const v = s[base + 2 * i]!;
      acc += v * v;
    }
    return acc / FRAME;
  });
}

describe('stereoFramePowers', () => {
  it('左右に交互の標本（ch0＝左、ch1＝右）を、160標本（10ms）ごとの平均の電力にする。端の半端な標本は捨てる', () => {
    const s = interleaved([0.5, 0], [0.25, 1]);
    const withTail = Float32Array.from([...s, 1, 1, 1]);
    const p = stereoFramePowers(withTail);
    expect(p.L).toBeInstanceOf(Float64Array);
    expect(Array.from(p.L)).toEqual([0.25, 0]);
    expect(Array.from(p.R)).toEqual([0.0625, 1]);
  });

  it('凍結した規則と同じ順に足す（ビットまで同じ）', () => {
    const s = wobbly(9);
    const p = stereoFramePowers(s);
    expect(Array.from(p.L)).toEqual(frozenPower(s, 0));
    expect(Array.from(p.R)).toEqual(frozenPower(s, 1));
  });

  it('1フレームに満たなければ空', () => {
    expect(stereoFramePowers(new Float32Array(FRAME * 2 - 1)).L.length).toBe(0);
  });
});

describe('createStereoPowerStream', () => {
  it.each([[1], [7], [1281], [4096], [65536]])('どこで切れたかけらで渡しても（%i バイトずつ）、まとめて計算したものと同じ', (size) => {
    const s = wobbly(37);
    const bytes = bytesOf(s);
    const stream = createStereoPowerStream();
    for (let k = 0; k < bytes.length; k += size) stream.push(bytes.subarray(k, k + size));
    const got = stream.finish();
    expect(Array.from(got.L)).toEqual(frozenPower(s, 0));
    expect(Array.from(got.R)).toEqual(frozenPower(s, 1));
  });

  it('4バイトにそろっていない位置から始まるかけらも読める', () => {
    const s = wobbly(3);
    const padded = Buffer.concat([Buffer.alloc(1), bytesOf(s)]).subarray(1);
    expect(padded.byteOffset % 4).not.toBe(0);
    const stream = createStereoPowerStream();
    stream.push(padded);
    expect(Array.from(stream.finish().L)).toEqual(frozenPower(s, 0));
  });

  it('最後の半端なフレームは捨てる。何も来なければ空', () => {
    const stream = createStereoPowerStream();
    stream.push(bytesOf(wobbly(2)));
    stream.push(Buffer.alloc(100));
    expect(stream.finish().L.length).toBe(2);
    expect(createStereoPowerStream().finish().R.length).toBe(0);
  });
});

describe('smoothToDb', () => {
  it('前後2フレーム（端では短い窓）の電力の平均を dB にする', () => {
    const p = Float64Array.from([1, 0, 0, 0, 0, 0, 1e-3]);
    const out = smoothToDb(p);
    expect(out).toBeInstanceOf(Float64Array);
    expect(out[0]).toBeCloseTo(db(1 / 3), 12);
    expect(out[1]).toBeCloseTo(db(1 / 4), 12);
    expect(out[2]).toBeCloseTo(db(1 / 5), 12);
    expect(out[3]).toBe(db(0));
    expect(out[4]).toBeCloseTo(db(1e-3 / 5), 12);
    expect(out[6]).toBeCloseTo(db(1e-3 / 3), 12);
  });

  it('無音は -100dB で止める', () => {
    expect(Array.from(smoothToDb(new Float64Array(3)))).toEqual([-100, -100, -100]);
  });

  it('入力を書き換えない', () => {
    const p = Float64Array.from([1, 2, 3]);
    smoothToDb(p);
    expect(Array.from(p)).toEqual([1, 2, 3]);
  });
});

describe('levelsFromPowers', () => {
  it('左右の短いほうにそろえてから平らにする（長い側の最後のフレームは、そろえたあとの端の窓になる）', () => {
    const lv = levelsFromPowers(Float64Array.from([1, 1, 1, 1]), Float64Array.from([1, 1, 4]));
    expect(lv.n).toBe(3);
    expect(lv.frameSec).toBe(0.01);
    expect(lv.L.length).toBe(3);
    expect(lv.R[2]).toBeCloseTo(db((1 + 1 + 4) / 3), 12);
    expect(lv.L[2]).toBeCloseTo(db(1), 12);
  });
});

describe('writeLevels / readLevels', () => {
  const sample = (): Levels => levelsFromPowers(Float64Array.from([0.1, 0.2, 0, 3e-7]), Float64Array.from([1e-12, 0.5, 0.25, 0.125]));

  it('左の全フレーム、右の全フレームの順に Float64（リトルエンディアン）で書き、同じものを読み戻す', async () => {
    const path = join(dir, 'levels.f64');
    const lv = sample();
    await writeLevels(path, lv);
    const bytes = await readFile(path);
    expect(bytes.length).toBe(4 * 16);
    expect(bytes.readDoubleLE(0)).toBe(lv.L[0]);
    expect(bytes.readDoubleLE(4 * 8)).toBe(lv.R[0]);
    const back = await readLevels(path, 4);
    expect(back).toMatchObject({ n: 4, frameSec: 0.01 });
    expect(Array.from(back.L)).toEqual(Array.from(lv.L));
    expect(Array.from(back.R)).toEqual(Array.from(lv.R));
    // 書きかけは残さない
    expect(await readdir(dir)).toEqual(['levels.f64']);
  });

  it('書きかけの名前を指定できる（名前を変えるまで、正式な名前のファイルは現れない）', async () => {
    const path = join(dir, 'levels.f64');
    await writeLevels(path, sample(), join(dir, 'levels.f64.x.part'));
    expect(await readdir(dir)).toEqual(['levels.f64']);
  });

  it('左右の長さが n と合わなければ書かない', async () => {
    const lv = sample();
    await expect(writeLevels(join(dir, 'bad.f64'), { ...lv, n: 5 })).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([
    ['左に NaN', 'L', Number.NaN],
    ['右に +Inf', 'R', Number.POSITIVE_INFINITY],
    ['左に -Inf', 'L', Number.NEGATIVE_INFINITY],
  ] as const)('数でない音量（%s）は書かない（書きかけも残さない）', async (_, side, bad) => {
    const lv = sample();
    const broken = Float64Array.from(lv[side]);
    broken[2] = bad;
    const part = join(dir, 'bad.f64.x.part');
    await expect(writeLevels(join(dir, 'bad.f64'), { ...lv, [side]: broken }, part)).rejects.toThrow(/数でない値/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('hasNonFinite：どれか1つでも数でない音量があるか', () => {
    const lv = sample();
    expect(hasNonFinite(lv)).toBe(false);
    const broken = Float64Array.from(lv.R);
    broken[3] = Number.NaN;
    expect(hasNonFinite({ ...lv, R: broken })).toBe(true);
  });

  it.each([
    ['しるしのフレームの数より短い（途中で切れた）', Buffer.alloc(3 * 16), 4],
    ['しるしのフレームの数より長い', Buffer.alloc(5 * 16), 4],
    ['16バイトの倍数でない', Buffer.alloc(24), 1],
    ['空', Buffer.alloc(0), 1],
  ])('壊れたファイル（%s）は読まない', async (_, bytes, frames) => {
    const path = join(dir, 'levels.f64');
    await writeFile(path, bytes);
    await expect(readLevels(path, frames)).rejects.toThrow(/音量/);
  });

  it('フレームの数が1より小さい・整数でないしるしでは読まない', async () => {
    const path = join(dir, 'levels.f64');
    await writeFile(path, Buffer.alloc(0));
    await expect(readLevels(path, 0)).rejects.toThrow(/音量/);
    await expect(readLevels(path, 1.5)).rejects.toThrow(/音量/);
  });

  it('数でない値（NaN）が入っていれば読まない', async () => {
    const path = join(dir, 'levels.f64');
    const bytes = Buffer.alloc(16);
    bytes.writeDoubleLE(Number.NaN, 0);
    await writeFile(path, bytes);
    await expect(readLevels(path, 1)).rejects.toThrow(/音量/);
  });

  it('無いファイルは読めない', async () => {
    await expect(readLevels(join(dir, 'none.f64'), 1)).rejects.toThrow();
  });
});
