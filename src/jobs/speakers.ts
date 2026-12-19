import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Side } from '../stereo/split.js';

/**
 * speakers.json：話者ごとに分けるジョブで、左右の文字起こしと音量がそろったしるし（最後に書く）。
 * version 2（手順2）は、左右の文字起こし・フレームごとの左右の音量（levels.f64）・話し声が無かった側と、
 * 音量のフレームの数（levels.f64 の大きさを確かめる。途中で切れた音量を使わない）を持つ。
 * 手順1の version 1（音量が無い）は、結果として数えない（transcribe_start がやり直す）
 */

/** ジョブのフォルダの中の名前（store.ts の paths と同じもの） */
export const SPEAKERS_FILES = Object.freeze({ L: 'cohere_raw.L.txt', R: 'cohere_raw.R.txt', levels: 'levels.f64' });

/**
 * 名前は決まった値だけを受け付ける（読む側がジョブのフォルダにつなげても、フォルダの外を指さない）。
 * 左右とも話し声が無ければジョブは失敗にするので、しるしには現れない
 */
export const SpeakersSchema = z.object({
  version: z.literal(2),
  sides: z.object({ L: z.literal(SPEAKERS_FILES.L), R: z.literal(SPEAKERS_FILES.R) }),
  levels: z.literal(SPEAKERS_FILES.levels),
  /** その側の文字起こしが空だった（話し声が無かった）か */
  empty: z.object({ L: z.boolean(), R: z.boolean() }),
  /** levels.f64 のフレームの数（ファイルはちょうど frames*16 バイト） */
  frames: z.number().int().positive(),
}).refine((m) => !(m.empty.L && m.empty.R), { message: '左右とも空のしるしは書かない' });
export type SpeakersMark = z.infer<typeof SpeakersSchema>;

/** speakers.json に書く中身 */
export function speakersMark(empty: Readonly<Record<Side, boolean>>, frames: number): SpeakersMark {
  return {
    version: 2,
    sides: { L: SPEAKERS_FILES.L, R: SPEAKERS_FILES.R },
    levels: SPEAKERS_FILES.levels,
    empty: { L: empty.L, R: empty.R },
    frames,
  };
}

/** speakers.json を読む。無い・読めない・形が違う（手順1の version 1 を含む）ときは null */
export async function readSpeakers(path: string): Promise<SpeakersMark | null> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  const parsed = SpeakersSchema.safeParse(json);
  return parsed.success ? Object.freeze(parsed.data) : null;
}
