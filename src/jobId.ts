import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { addAbortSignal } from 'node:stream';
import type { SplitMode } from './stereo/split.js';

export type TranscribeSettings = Readonly<Record<string, string | number | boolean>>;

/** 文字起こしの設定。変えたら受付番号も変わり、古い結果を使い回さない */
export const TRANSCRIBE_SETTINGS = Object.freeze({
  engine: 'fluidaudio cohere-transcribe',
  model: '2.0',
  language: 'ja',
  mode: 'verbatim',
  timestamps: true,
  pipeline: 1,
});

/** 話者ごとに分ける文字起こしの設定（左右を別々に文字起こしするので、分けないものとは別の受付番号になる） */
const SPLIT_SETTINGS: TranscribeSettings = Object.freeze({ ...TRANSCRIBE_SETTINGS, split: 'left_right' });

/**
 * 分け方ごとの設定。分けないときは TRANSCRIBE_SETTINGS そのもの
 * （v0.1.0 と同じ受付番号になり、残っている結果をそのまま使い回せる）
 */
export function settingsFor(split: SplitMode): TranscribeSettings {
  return split === 'left_right' ? SPLIT_SETTINGS : TRANSCRIBE_SETTINGS;
}

const JOB_ID = /^[0-9a-f]{16}$/;

/**
 * ファイルの中身全体の SHA-256（ストリームで読むので大きな動画でもメモリを使わない）。
 * signal で取り消されたら読むのをやめる（呼び出しが取り消されたあとまで外付けの HDD を読み続けない）
 */
export function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path, { highWaterMark: 4 * 1024 * 1024 });
    if (signal) addAbortSignal(signal, stream);
    stream
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** 中身のハッシュと設定から受付番号（16桁の16進数）を作る */
export function makeJobId(contentHash: string, settings: TranscribeSettings = TRANSCRIBE_SETTINGS): string {
  return createHash('sha256')
    .update(contentHash)
    .update('\n')
    .update(JSON.stringify(settings))
    .digest('hex')
    .slice(0, 16);
}

export function isJobId(value: string): boolean {
  return JOB_ID.test(value);
}
