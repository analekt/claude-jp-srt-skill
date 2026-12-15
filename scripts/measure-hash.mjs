#!/usr/bin/env node
// transcribe_start のファイル全体の SHA-256 にかかる時間を測る（ビルド済みの dist/jobId.js を使う）
//   node scripts/measure-hash.mjs ファイル [ファイル ...]
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { hashFile } = await import(join(ROOT, 'dist', 'jobId.js'));

for (const file of process.argv.slice(2)) {
  const { size } = await stat(file);
  const t0 = process.hrtime.bigint();
  await hashFile(file);
  const sec = Number(process.hrtime.bigint() - t0) / 1e9;
  const gb = size / 1e9;
  console.log(`${file}\t${gb.toFixed(2)} GB\t${sec.toFixed(2)} 秒\t${(gb / sec).toFixed(2)} GB/秒`);
}
