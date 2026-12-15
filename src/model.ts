import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { SrtError } from './errors.js';
import { isExecutableFile } from './executable.js';
import { EXTENSION_NAME, isExtension } from './launcher.js';

/** Cohere Transcribe 2.0（f16）で、単語の時刻まで出すのに要るファイル */
export const MODEL_FILES: readonly string[] = [
  'cohere_encoder_v3.mlmodelc',
  'cohere_decoder_cache_external_v4.mlmodelc',
  'cohere_alignment_head.mlmodelc',
  'alignment_tokenizer.json',
  'vocab.json',
];

/** 文字起こしのプログラムとモデルがそろっているかを確かめる */
export async function assertModelReady(modelDir: string, cliPath: string): Promise<void> {
  await assertCliReady(cliPath);
  await assertModelFilesReady(modelDir);
}

/** 文字起こしのプログラム（拡張では同梱）が実行できるか */
export async function assertCliReady(cliPath: string): Promise<void> {
  if (!(await isExecutableFile(cliPath))) {
    const fix = isExtension()
      ? `拡張 ${EXTENSION_NAME} が壊れているかもしれません。Claude の設定 → 拡張機能で ${EXTENSION_NAME} を入れ直してください`
      : 'COHERE_SRT_CLI に、ビルドした fluidaudiocli のパスを指定して、起動し直してください';
    throw new SrtError('model_not_ready', `文字起こしのプログラム（fluidaudiocli）が見つかりません: ${cliPath}。${fix}`);
  }
}

/** 指定されたフォルダにモデルがそろっているか（自分で管理しないフォルダのとき） */
export async function assertModelFilesReady(modelDir: string): Promise<void> {
  const checks = await Promise.all(
    MODEL_FILES.map(async (name) => ((await exists(join(modelDir, name))) ? null : name)),
  );
  const missing = checks.filter((n): n is string => n !== null);
  if (missing.length > 0) {
    const fix = isExtension()
      ? `Claude の設定 → 拡張機能 → ${EXTENSION_NAME} の設定の「モデルのフォルダー」で、モデルの f16 フォルダーを選び直すか、`
        + '空にしてください（空なら、初回に自動でダウンロードします）'
      : 'COHERE_SRT_MODEL_DIR で指定したフォルダーです。モデルの f16 フォルダーを指定し直すか、'
        + '指定を外して起動し直してください（外すと、初回に自動でダウンロードします）';
    throw new SrtError(
      'model_not_ready',
      `文字起こしのモデルがそろっていません（${modelDir} に ${missing.join('、')} がありません）。${fix}`,
    );
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}
