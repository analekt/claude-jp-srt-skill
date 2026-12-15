import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveInputPath, resolveOutputDir } from '../src/paths.js';
import { makeTmpDir, removeDir, withEnv } from './helpers.js';

let root: string;
let allowed: string;
let outside: string;

beforeAll(async () => {
  root = await makeTmpDir();
  allowed = join(root, 'allowed');
  outside = join(root, 'outside');
  await mkdir(join(allowed, 'sub'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(join(root, 'allowed2'), { recursive: true });
  await writeFile(join(allowed, 'talk.mp3'), 'x');
  await writeFile(join(allowed, 'sub', 'Talk.MP4'), 'x');
  await writeFile(join(allowed, 'notes.txt'), 'x');
  await writeFile(join(outside, 'secret.mp3'), 'x');
  await writeFile(join(root, 'allowed2', 'other.mp3'), 'x');
  await symlink(join(outside, 'secret.mp3'), join(allowed, 'link.mp3'));
});

afterAll(() => removeDir(root));

const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe('resolveInputPath', () => {
  it('accepts a supported file inside an allowed folder and returns its real path', async () => {
    const got = await resolveInputPath(join(allowed, 'talk.mp3'), [allowed]);
    expect(got).toBe(await realpath(join(allowed, 'talk.mp3')));
  });

  it('accepts files in subfolders and upper-case extensions', async () => {
    await expect(resolveInputPath(join(allowed, 'sub', 'Talk.MP4'), [allowed])).resolves.toMatch(/Talk\.MP4$/);
  });

  it('accepts an allowed folder given through a symlink (e.g. /tmp → /private/tmp)', async () => {
    const real = await realpath(allowed);
    await expect(resolveInputPath(join(real, 'talk.mp3'), [allowed])).resolves.toBeTruthy();
    await expect(resolveInputPath(join(allowed, 'talk.mp3'), [real])).resolves.toBeTruthy();
  });

  it('rejects a relative path', async () => {
    expect(await codeOf(resolveInputPath('talk.mp3', [allowed]))).toBe('path_not_allowed');
  });

  it('rejects a file outside every allowed folder without saying whether it exists', async () => {
    expect(await codeOf(resolveInputPath(join(outside, 'secret.mp3'), [allowed]))).toBe('path_not_allowed');
    expect(await codeOf(resolveInputPath(join(outside, 'missing.mp3'), [allowed]))).toBe('path_not_allowed');
  });

  it('does not treat a folder that only shares a prefix as allowed', async () => {
    expect(await codeOf(resolveInputPath(join(root, 'allowed2', 'other.mp3'), [allowed]))).toBe('path_not_allowed');
  });

  it('rejects ../ that climbs out of the allowed folder', async () => {
    expect(await codeOf(resolveInputPath(join(allowed, '..', 'outside', 'secret.mp3'), [allowed]))).toBe('path_not_allowed');
  });

  it('rejects a symlink inside the allowed folder that points outside it', async () => {
    expect(await codeOf(resolveInputPath(join(allowed, 'link.mp3'), [allowed]))).toBe('path_not_allowed');
  });

  it('reports a missing file inside an allowed folder as file_not_found', async () => {
    expect(await codeOf(resolveInputPath(join(allowed, 'missing.mp3'), [allowed]))).toBe('file_not_found');
  });

  it('rejects an unsupported extension and a folder as unsupported_format', async () => {
    expect(await codeOf(resolveInputPath(join(allowed, 'notes.txt'), [allowed]))).toBe('unsupported_format');
    expect(await codeOf(resolveInputPath(join(allowed, 'sub'), [allowed]))).toBe('unsupported_format');
  });

  it('rejects everything when no folder is allowed', async () => {
    expect(await codeOf(resolveInputPath(join(allowed, 'talk.mp3'), []))).toBe('path_not_allowed');
  });

  it('skips an allowed folder that does not exist', async () => {
    const got = await resolveInputPath(join(allowed, 'talk.mp3'), [join(root, 'gone'), allowed]);
    expect(got).toMatch(/talk\.mp3$/);
  });

  it('accepts a file anywhere when the root folder / is allowed', async () => {
    await expect(resolveInputPath(join(outside, 'secret.mp3'), ['/'])).resolves.toMatch(/secret\.mp3$/);
    await expect(resolveInputPath(join(allowed, 'link.mp3'), ['/'])).resolves.toMatch(/secret\.mp3$/);
  });

  it('tells how to allow the folder, without pointing to a settings screen that may not exist', async () => {
    const err = await resolveInputPath(join(outside, 'secret.mp3'), [allowed]).catch((e: Error) => e);
    const message = (err as Error).message;
    expect(message).toContain(outside);
    expect(message).toContain(allowed);
    expect(message).toContain('COHERE_SRT_ALLOWED_DIRS');
    expect(message).not.toContain('拡張');
  });

  it('points to the extension settings only when launched as the Claude Desktop extension', async () => {
    await withEnv({ COHERE_SRT_LAUNCHER: 'mcpb' }, async () => {
      const err = await resolveInputPath(join(outside, 'secret.mp3'), [allowed]).catch((e: Error) => e);
      const message = (err as Error).message;
      expect(message).toContain('拡張機能 → jp-srt');
      expect(message).toContain('どこのファイルでも扱う');
      expect(message).toContain(outside);
      expect(message).not.toContain('COHERE_SRT_ALLOWED_DIRS');
    });
  });

  it('marks an allowed folder that is missing (e.g. an unplugged drive), since it is not really allowed', async () => {
    const gone = join(root, 'gone');
    const err = await resolveInputPath(join(gone, 'talk.mp3'), [gone, allowed]).catch((e: Error) => e);
    const message = (err as Error).message;
    expect(message).toContain(`${gone}（見つかりません）`);
    expect(message).not.toContain(`${allowed}（見つかりません）`);
  });

  it('reports a file macOS will not let it read as permission_denied, with where to allow it', async () => {
    const locked = join(allowed, 'locked.mp3');
    await writeFile(locked, 'x');
    await chmod(locked, 0o000);
    try {
      const err = await resolveInputPath(locked, [allowed]).catch((e: Error & { code?: string }) => e);
      expect((err as { code?: string }).code).toBe('permission_denied');
      const message = (err as Error).message;
      expect(message).toContain('プライバシーとセキュリティ');
      expect(message).toContain('ファイルとフォルダ');
      expect(message).toContain('ターミナル');
      // システム設定の「ファイルとフォルダ」の項目名（日本語）は「デスクトップ」「書類」「ダウンロード」
      expect(message).toContain('「デスクトップ」「書類」「ダウンロード」');
      expect(message).not.toContain('デスクトップフォルダ');
      expect(message).toContain('開き直');
      await withEnv({ COHERE_SRT_LAUNCHER: 'mcpb' }, async () => {
        const ext = await resolveInputPath(locked, [allowed]).catch((e: Error) => e);
        expect((ext as Error).message).toContain('Claude');
        expect((ext as Error).message).not.toContain('ターミナル');
      });
    } finally {
      await chmod(locked, 0o644);
    }
  });

  it('reports a folder it may not enter as permission_denied, not as a missing file', async () => {
    const closed = join(allowed, 'closed');
    await mkdir(closed, { recursive: true });
    await writeFile(join(closed, 'talk.mp3'), 'x');
    await chmod(closed, 0o000);
    try {
      expect(await codeOf(resolveInputPath(join(closed, 'talk.mp3'), [allowed]))).toBe('permission_denied');
    } finally {
      await chmod(closed, 0o755);
    }
  });

  it('says the output folder cannot be written to (not read) when it may not enter it', async () => {
    const parent = join(allowed, 'outparent');
    await mkdir(join(parent, 'out'), { recursive: true });
    await chmod(parent, 0o000);
    try {
      const err = await resolveOutputDir(join(parent, 'out'), [allowed]).catch((e: Error & { code?: string }) => e);
      expect((err as { code?: string }).code).toBe('permission_denied');
      expect((err as Error).message).toContain('書き込');
      expect((err as Error).message).not.toContain('読むのを');
    } finally {
      await chmod(parent, 0o755);
    }
  });

  it('names the real folder, not the link\'s, when a symlink points outside', async () => {
    const err = await resolveInputPath(join(allowed, 'link.mp3'), [allowed]).catch((e: Error) => e);
    expect((err as Error).message).toContain(`（${await realpath(outside)}）`);
  });
});

describe('resolveOutputDir', () => {
  it('names the output folder itself as the one to allow', async () => {
    const err = await resolveOutputDir(outside, [allowed]).catch((e: Error & { code?: string }) => e);
    expect((err as { code?: string }).code).toBe('path_not_allowed');
    expect((err as Error).message).toContain(`（${outside}）`);
    expect((err as Error).message).not.toContain('拡張');
  });
});
