#!/usr/bin/env node
// 手元のモデルのフォルダを、固定したリビジョンの一覧（dist/modelManifest.js）と照らす。大きさとハッシュがすべて合うか。
//   node scripts/verify-model-manifest.mjs <f16 のフォルダ> [--seed]
// --seed：すべて合ったときだけ、自動ダウンロードの置き場所（~/Library/Application Support/cohere-srt/models/...）へ
//         APFS のクローンで写す（中身は共有されるので、ディスクはほとんど使わない）。ダウンロードせずに済ませる開発機向け。
// 先に npm run build しておく。
import { constants } from 'node:fs';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { managedModelDir } from '../dist/config.js';
import { hashModelFile } from '../dist/modelHash.js';
import { MODEL_MANIFEST, MODEL_REVISION } from '../dist/modelManifest.js';

const [dir, flag] = process.argv.slice(2);
if (!dir) {
  console.error('使い方: verify-model-manifest.mjs <f16 のフォルダ> [--seed]');
  process.exit(2);
}

let bad = 0;
for (const spec of MODEL_MANIFEST) {
  const path = join(dir, spec.path);
  const size = await stat(path).then((s) => s.size, () => null);
  const ok = size === spec.size && (await hashModelFile(path, spec));
  if (!ok) bad += 1;
  console.log(`${ok ? 'OK' : 'NG'}  ${spec.path}${size === spec.size ? '' : `（大きさ ${size} / ${spec.size}）`}`);
}
console.log(`${MODEL_MANIFEST.length - bad}/${MODEL_MANIFEST.length} が一覧（リビジョン ${MODEL_REVISION}）と一致`);
if (bad > 0) process.exit(1);

if (flag === '--seed') {
  const home = process.env.COHERE_SRT_HOME ?? join(homedir(), 'Library', 'Application Support', 'cohere-srt');
  const target = managedModelDir(home);
  for (const spec of MODEL_MANIFEST) {
    const to = join(target, spec.path);
    if ((await stat(to).then((s) => s.size, () => null)) === spec.size) continue;
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(dir, spec.path), to, constants.COPYFILE_FICLONE_FORCE);
  }
  console.log(`クローンで写しました: ${target}`);
}
