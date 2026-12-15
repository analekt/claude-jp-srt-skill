#!/usr/bin/env node
// 拡張に同梱する npm のパッケージの一覧と、それぞれのライセンスの全文を THIRD_PARTY_NOTICES.md に書く。
//   node scripts/third-party-notices.mjs <node_modules のあるフォルダ> <Apache-2.0 の全文> <書き出すファイル>
// LICENSE のファイルを持たないパッケージ（budoux など）は、package.json の license の種類から全文を補う。
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [root, apachePath, outPath] = process.argv.slice(2);
if (!root || !apachePath || !outPath) {
  console.error('使い方: third-party-notices.mjs <フォルダ> <Apache-2.0 の全文> <書き出すファイル>');
  process.exit(2);
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt))?$/i;

async function packageDirs(modules) {
  const names = await readdir(modules).catch(() => []);
  const dirs = [];
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    if (name.startsWith('@')) {
      for (const sub of (await readdir(join(modules, name))).sort()) dirs.push(join(modules, name, sub));
    } else {
      dirs.push(join(modules, name));
    }
  }
  // 入れ子の node_modules（版の違う同じパッケージ）も拾う
  const nested = [];
  for (const dir of dirs) nested.push(...(await packageDirs(join(dir, 'node_modules'))));
  return [...dirs, ...nested];
}

async function describe(dir) {
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const files = (await readdir(dir)).filter((f) => LICENSE_FILE.test(f)).sort();
  const texts = await Promise.all(files.map(async (f) => ({ file: f, text: (await readFile(join(dir, f), 'utf8')).trim() })));
  return { name: pkg.name, version: pkg.version, license: pkg.license ?? '(不明)', repository: pkg.repository?.url ?? pkg.repository ?? '', texts };
}

const apache = (await readFile(apachePath, 'utf8')).trim();
const seen = new Set();
const packages = [];
for (const dir of await packageDirs(join(root, 'node_modules'))) {
  const p = await describe(dir);
  const key = `${p.name}@${p.version}`;
  if (seen.has(key)) continue;
  seen.add(key);
  packages.push(p);
}
packages.sort((a, b) => a.name.localeCompare(b.name));

const missing = packages.filter((p) => p.texts.length === 0 && p.license !== 'Apache-2.0');
if (missing.length > 0) {
  console.error(`ライセンスの全文が見つからないパッケージ: ${missing.map((p) => `${p.name}@${p.version}（${p.license}）`).join('、')}`);
  process.exit(1);
}

const lines = [
  '# 同梱しているソフトウェアのライセンス',
  '',
  'この拡張には、次の npm パッケージが入っています。fluidaudiocli（FluidAudio）のライセンスは licenses/FluidAudio にあります。',
  '',
  '| パッケージ | 版 | ライセンス |',
  '| --- | --- | --- |',
  ...packages.map((p) => `| ${p.name} | ${p.version} | ${p.license} |`),
  '',
  '## 文字起こしのモデル（同梱していない）',
  '',
  'モデルはこの拡張に入っていません。初回に、使う人の Mac が Hugging Face から直接ダウンロードします。',
  '',
  '- FluidInference/cohere-transcribe-2.0-coreml（Core ML に変換したもの。Apache-2.0）: https://huggingface.co/FluidInference/cohere-transcribe-2.0-coreml',
  '- 元のモデル CohereLabs/cohere-transcribe-2.0（Apache-2.0）: https://huggingface.co/CohereLabs/cohere-transcribe-2.0',
  '',
  'Cohere Transcribe は Cohere のモデルです。この拡張は Cohere の公式のものではなく、Cohere が認めたものでもありません。',
  'Apache License 2.0 の全文は、この文書の最後にあります。',
  '',
];
for (const p of packages) {
  lines.push(`## ${p.name} ${p.version}（${p.license}）`, '');
  if (p.repository) lines.push(`${p.repository}`, '');
  if (p.texts.length === 0) {
    lines.push('パッケージに LICENSE のファイルが無いため、package.json の license（Apache-2.0）の全文を、この文書の最後に載せています。', '');
  }
  for (const t of p.texts) lines.push(`### ${t.file}`, '', '```', t.text, '```', '');
}
lines.push('## Apache License 2.0（全文）', '', '```', apache, '```', '');
await writeFile(outPath, lines.join('\n'));
console.error(`${packages.length} 個のパッケージを ${outPath} に書きました`);
