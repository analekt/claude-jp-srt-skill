import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readSpeakers, SPEAKERS_FILES, SpeakersSchema, speakersMark } from '../../src/jobs/speakers.js';
import { JobStore } from '../../src/jobs/store.js';
import { makeTmpDir, removeDir } from '../helpers.js';

let dir: string;
beforeEach(async () => { dir = await makeTmpDir(); });
afterEach(() => removeDir(dir));

describe('speakers.json（version 2）', () => {
  it('左右の文字起こし・音量のファイル名、話し声が無かった側と、音量のフレームの数を書く', () => {
    expect(speakersMark({ L: false, R: true }, 1234)).toEqual({
      version: 2,
      sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' },
      levels: 'levels.f64',
      empty: { L: false, R: true },
      frames: 1234,
    });
  });

  it('ファイル名は、ジョブのフォルダの決まった名前と同じ', () => {
    const p = new JobStore(dir).paths('0123456789abcdef');
    expect(SPEAKERS_FILES).toEqual({ L: basename(p.sides.L.raw), R: basename(p.sides.R.raw), levels: basename(p.levels) });
  });

  it('書いたものを読み戻せる', async () => {
    const path = join(dir, 'speakers.json');
    await writeFile(path, `${JSON.stringify(speakersMark({ L: true, R: false }, 5))}\n`);
    await expect(readSpeakers(path)).resolves.toEqual(speakersMark({ L: true, R: false }, 5));
  });

  it.each([
    ['手順1の version 1', { version: 1, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' } }],
    ['ジョブのフォルダの外を指す名前', { ...speakersMark({ L: false, R: false }, 5), sides: { L: '../../etc/passwd', R: 'cohere_raw.R.txt' } }],
    ['違う音量のファイル名', { ...speakersMark({ L: false, R: false }, 5), levels: '/tmp/levels.f64' }],
    ['空の側の印が無い', { version: 2, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' }, levels: 'levels.f64', frames: 5 }],
    ['フレームの数が無い', { version: 2, sides: { L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt' }, levels: 'levels.f64', empty: { L: false, R: false } }],
    ['フレームの数が0', { ...speakersMark({ L: false, R: false }, 5), frames: 0 }],
    ['フレームの数が整数でない', { ...speakersMark({ L: false, R: false }, 5), frames: 2.5 }],
    ['左右とも空', speakersMark({ L: true, R: true }, 5)],
  ])('読めない形（%s）は null', async (_, mark) => {
    const path = join(dir, 'speakers.json');
    await writeFile(path, JSON.stringify(mark));
    await expect(readSpeakers(path)).resolves.toBeNull();
    expect(SpeakersSchema.safeParse(mark).success).toBe(false);
  });

  it('無いファイル・JSON でないファイルは null', async () => {
    await expect(readSpeakers(join(dir, 'none.json'))).resolves.toBeNull();
    const path = join(dir, 'speakers.json');
    await writeFile(path, '{not json');
    await expect(readSpeakers(path)).resolves.toBeNull();
  });
});
