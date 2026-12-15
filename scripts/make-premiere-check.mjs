#!/usr/bin/env node
// Premiere で「4段階のスタイルで、行が画面の90%に収まるか」を確かめるための SRT と手順書を作る（README の「開発」）。
//   node scripts/make-premiere-check.mjs   → build/premiere-check/（先に npm run build）
// 各スタイル（13・16・20・24字）で、1行をちょうど上限の字数まで埋めた、いちばん幅を取る字幕を並べる。
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fontSizeLimits } from '../dist/fontSize.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'build', 'premiere-check');
const STYLES = [
  { name: '特大', chars: 13 },
  { name: '大きめ', chars: 16 },
  { name: '標準', chars: 20 },
  { name: '小さめ', chars: 24 },
];
// 幅の違う字を混ぜる。全角は1字、半角は0.5字と数える（字幕の組み立てと同じ数え方）
const SAMPLES = [
  ['漢字', '鬱蒼とした森の奥深くで静かに眠る古い図書館の書架に並ぶ全集'],
  ['かな', 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほ'],
  ['カタカナ・長音', 'コミュニタリアニズムとリバタリアニズムのディベートシーズン'],
  ['全角英字', 'ＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭＷＭ'],
  ['記号', '「」（）『』！？・…――〜「」（）『』！？・…――〜「」（）'],
];
const HALF = '1234567890ABCDEFGHIJWMWMWMWMWMWMWMWMWMWMWMWMWMWMWMWMWM';

const ts = (sec) => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

function srt(chars) {
  const cues = [];
  for (const [label, text] of SAMPLES) {
    const line = [...text].slice(0, chars).join('');
    cues.push([`${label}（${chars}字×2行）`, `${line}\n${line}`]);
  }
  cues.push([`半角（${chars * 2}字＝${chars}字ぶん）`, HALF.slice(0, chars * 2)]);
  cues.push(['1行だけ（いちばん長い行）', [...SAMPLES[0][1]].slice(0, chars).join('')]);
  return cues.map(([, body], i) => `${i + 1}\n${ts(i * 4)} --> ${ts(i * 4 + 3.5)}\n${body}\n`).join('\n');
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const rows = [];
for (const s of STYLES) {
  const limits = fontSizeLimits(s.chars, null);
  const file = `${s.chars}字_${s.name}.srt`;
  await writeFile(join(OUT, file), srt(s.chars));
  rows.push(`| ${s.name}（${s.chars}字） | ${file} | ${limits.fhd}px | ${limits.uhd}px |`);
}
await writeFile(join(OUT, 'CHECKLIST.md'), [
  '# Premiere での見え方の確かめ方',
  '',
  'それぞれの SRT は、1行を上限の字数ちょうどまで埋めた字幕だけでできています（漢字・かな・カタカナ・全角英字・記号・半角）。',
  '',
  '| スタイル | ファイル | FHD（1920×1080）のフォントサイズ | 4K UHD（3840×2160）のフォントサイズ |',
  '| --- | --- | --- | --- |',
  ...rows,
  '',
  '## 手順',
  '',
  '1. FHD（1920×1080）のシーケンスを作り、SRT を読み込んでキャプショントラックに置く。',
  '2. キャプションのフォントを、実際に使う字幕フォントにし、上の表のフォントサイズにする。縁取りや背景は、本番と同じにする。',
  '3. 1枚ずつ見て、次を確かめる。',
  '   - [ ] 行が自動で折り返されていない（2行の字幕が3行になっていない）',
  '   - [ ] 左右の端が、画面の端から5%（FHD なら96px）より内側にある。セーフマージンのガイドを「タイトルセーフ90%」にすると見やすい',
  '   - [ ] 全角英字（ＷＭ）と記号の行もはみ出さない',
  '   - [ ] 半角の行（字数の2倍の半角）もはみ出さない',
  '4. はみ出したら、そのスタイルとフォント名・縁取りの太さを控え、フォントサイズを1pxずつ下げて収まる値を記録する。',
  '5. 4K UHD（3840×2160）のシーケンスでも、表の 4K の値で同じことを確かめる（時間があれば）。',
  '6. 収まった値で、キャプショントラックスタイル（例：「標準20字」）を4つ保存する。',
  '',
  '結果（フォント名、スタイルごとの収まったサイズ、はみ出した字の種類）を教えてもらえれば、字幕の組み立ての数え方か、フォントサイズの上限の計算を直します。',
  '',
].join('\n'));
console.log(`できました: ${OUT}`);
