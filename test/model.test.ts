import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { assertCliReady, assertModelReady } from '../src/model.js';
import { FAKE_CLI, makeModelDir, makeTmpDir, removeDir, withEnv } from './helpers.js';

let root: string;
let modelDir: string;
beforeAll(async () => {
  root = await makeTmpDir();
  modelDir = await makeModelDir(root);
});
afterAll(() => removeDir(root));

describe('assertModelReady', () => {
  it('passes when the program and all model files are there', async () => {
    await expect(assertModelReady(modelDir, FAKE_CLI)).resolves.toBeUndefined();
  });

  it('reports a missing model folder as model_not_ready', async () => {
    await expect(assertModelReady(join(root, 'nope'), FAKE_CLI)).rejects.toMatchObject({ code: 'model_not_ready' });
  });

  it('names the missing files', async () => {
    const partial = await makeModelDir(join(root, 'partial'));
    await rm(join(partial, 'vocab.json'));
    await expect(assertModelReady(partial, FAKE_CLI)).rejects.toMatchObject({
      code: 'model_not_ready', message: expect.stringContaining('vocab.json'),
    });
  });

  it('says how to fix a wrong model folder, in the words of where it was set', async () => {
    const missing = join(root, 'nowhere');
    const plain = await assertModelReady(missing, FAKE_CLI).catch((e: Error) => e.message);
    expect(plain).toContain('COHERE_SRT_MODEL_DIR');
    expect(plain).toContain('自動でダウンロード');
    await withEnv({ COHERE_SRT_LAUNCHER: 'mcpb' }, async () => {
      const ext = await assertModelReady(missing, FAKE_CLI).catch((e: Error) => e.message);
      expect(ext).toContain('jp-srt の設定');
      expect(ext).toContain('モデルのフォルダー');
      expect(ext).not.toContain('COHERE_SRT_MODEL_DIR');
    });
  });

  it('says how to fix a missing transcription program, in the words of how the server was started', async () => {
    const missing = join(root, 'no-cli');
    const plain = await assertCliReady(missing).catch((e: Error) => e.message);
    expect(plain).toContain('COHERE_SRT_CLI');
    await withEnv({ COHERE_SRT_LAUNCHER: 'mcpb' }, async () => {
      const ext = await assertCliReady(missing).catch((e: Error) => e.message);
      expect(ext).toContain('jp-srt');
      expect(ext).toContain('入れ直');
      expect(ext).not.toContain('COHERE_SRT_CLI');
    });
  });

  it('reports a missing or non-executable program as model_not_ready', async () => {
    await expect(assertModelReady(modelDir, join(root, 'no-cli'))).rejects.toMatchObject({ code: 'model_not_ready' });
    await expect(assertModelReady(modelDir, join(modelDir, 'vocab.json'))).rejects.toMatchObject({ code: 'model_not_ready' });
  });
});

describe('assertCliReady', () => {
  it('checks only the program', async () => {
    await expect(assertCliReady(FAKE_CLI)).resolves.toBeUndefined();
    await expect(assertCliReady(join(root, 'no-cli'))).rejects.toMatchObject({ code: 'model_not_ready' });
  });
});
