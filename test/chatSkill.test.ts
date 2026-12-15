import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
// @ts-expect-error スクリプトは JavaScript（型なし）
import { makeChatSkill } from '../scripts/make-chat-skill.mjs';

const ROOT = join(import.meta.dirname, '..');
const read = (p: string) => readFile(join(ROOT, p), 'utf8');

describe('chat skill (jp-srt) made from skills/srt/SKILL.md', () => {
  it('names the skill jp-srt and talks about the extension, not Claude Code commands', async () => {
    const out: string = makeChatSkill(await read('skills/srt/SKILL.md'), {
      setup: await read('skills/chat/setup.md'), allow: await read('skills/chat/allow.md'),
    });
    expect(out).toMatch(/^---\nname: jp-srt\ndescription: .+\n---\n/);
    expect(out).toContain('# jp-srt：');
    expect(out).not.toContain('claude mcp');
    expect(out).not.toContain('cohere-srt');
    expect(out).not.toContain('<!--');
    expect(out).toContain('「どこのファイルでも扱う」');
    expect(out).toContain('Option＋Command＋C');
  });

  it('keeps every step of the shared procedure', async () => {
    const source = await read('skills/srt/SKILL.md');
    const out: string = makeChatSkill(source, { setup: 'S', allow: 'A' });
    const headings = (t: string) => t.split('\n').filter((l) => l.startsWith('### '));
    expect(headings(out)).toEqual(headings(source));
    expect(out).toContain('model_download_required');
  });

  it('refuses a SKILL.md without the markers', () => {
    expect(() => makeChatSkill('---\nname: x\n---\nbody', { setup: 'S', allow: 'A' })).toThrow(/setup/);
  });
});
