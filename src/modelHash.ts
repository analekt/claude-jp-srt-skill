import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { ModelFile } from './modelManifest.js';

/**
 * ダウンロードしたファイルが一覧のハッシュと一致するか。読みながら計算する（4GB でもメモリを使わない）。
 * gitsha1 は git の blob の形（"blob <大きさ>\0" を先に流す）
 */
export async function hashModelFile(path: string, spec: ModelFile, signal?: AbortSignal): Promise<boolean> {
  const hash = createHash(spec.kind === 'sha256' ? 'sha256' : 'sha1');
  if (spec.kind === 'gitsha1') hash.update(`blob ${spec.size}\0`);
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk as Buffer);
  return hash.digest('hex') === spec.hash;
}
