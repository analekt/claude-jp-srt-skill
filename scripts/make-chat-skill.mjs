#!/usr/bin/env node
// claude.ai（Claude Desktop のチャット）にアップロードするスキル jp-srt を、skills/srt/SKILL.md から作る。
//   node scripts/make-chat-skill.mjs   → build/skill/jp-srt/（.claude-plugin/plugin.json と skills/jp-srt/SKILL.md）と build/jp-srt-skill.zip
// 手順の本文は Claude Code 版と共有し、<!-- setup --> と <!-- allow --> の部分だけを skills/chat/ の文に差し替える。
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'jp-srt';
const DESCRIPTION = 'Premiere Proから書き出した音声（mp3・m4a・wav）や横動画（mp4）から、日本語のSRT字幕を作る。'
  + '文字起こしと字幕の組み立てはMac上の拡張jp-srt（Claude Desktop）が行い、Claudeは行数と字数の確認、誤変換と脱字の修正、抜けた句点の補い、結果の報告を受け持つ。'
  + '「字幕を作って」「SRTにして」「文字起こしして字幕に」などの依頼で使う。';

/** claude.ai のプラグイン一覧に出す名前。name（jp-srt）は識別子なので変えない */
const DISPLAY_NAME = 'Japanese Subtitle Skill';

/** プラグインのマニフェスト（.claude-plugin/plugin.json）。version は package.json の版 */
export function makePluginManifest(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`version が x.y.z の形ではありません: ${version}`);
  return Object.freeze({
    name: NAME,
    displayName: DISPLAY_NAME,
    version,
    description: 'Premiere Proから書き出した音声や横動画から、日本語のSRT字幕を作るスキル。文字起こしはMacの拡張jp-srt（Claude Desktop）が行う。',
    author: Object.freeze({ name: 'analekt', url: 'https://github.com/analekt' }),
    homepage: 'https://github.com/analekt/claude-jp-srt-skill',
    repository: 'https://github.com/analekt/claude-jp-srt-skill',
    license: 'MIT',
  });
}

/** 本文を作る（試験から呼ぶので export する） */
export function makeChatSkill(source, parts) {
  const swap = (text, tag, body) => {
    const re = new RegExp(`<!-- ${tag}:start -->\\n[\\s\\S]*?<!-- ${tag}:end -->\\n`);
    if (!re.test(text)) throw new Error(`SKILL.md に <!-- ${tag}:start --> 〜 <!-- ${tag}:end --> がありません`);
    return text.replace(re, `${body.trim()}\n`);
  };
  const body = swap(swap(source, 'setup', parts.setup), 'allow', parts.allow)
    .replace(/^---\n[\s\S]*?\n---\n/, `---\nname: ${NAME}\ndescription: ${DESCRIPTION}\n---\n`)
    .replace(/^# \/srt：/m, `# ${NAME}：`)
    .replaceAll('cohere-srt', NAME);
  if (DESCRIPTION.length > 1024) throw new Error('description が1024字を超えています');
  return body;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = await readFile(join(ROOT, 'skills', 'srt', 'SKILL.md'), 'utf8');
  const parts = {
    setup: await readFile(join(ROOT, 'skills', 'chat', 'setup.md'), 'utf8'),
    allow: await readFile(join(ROOT, 'skills', 'chat', 'allow.md'), 'utf8'),
  };
  const outDir = join(ROOT, 'build', 'skill');
  const zip = join(ROOT, 'build', `${NAME}-skill.zip`);
  await rm(outDir, { recursive: true, force: true });
  await rm(zip, { force: true });
  const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  // プラグインの形：jp-srt/.claude-plugin/plugin.json と jp-srt/skills/jp-srt/SKILL.md
  const pluginDir = join(outDir, NAME);
  await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true });
  await mkdir(join(pluginDir, 'skills', NAME), { recursive: true });
  await writeFile(join(pluginDir, '.claude-plugin', 'plugin.json'), `${JSON.stringify(makePluginManifest(version), null, 2)}\n`);
  await writeFile(join(pluginDir, 'skills', NAME, 'SKILL.md'), makeChatSkill(source, parts));
  execFileSync('zip', ['-q', '-r', '-X', zip, NAME], { cwd: outDir });
  console.log(`できました: ${zip}`);
}
