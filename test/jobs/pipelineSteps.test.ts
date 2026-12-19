import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkResult } from '../../src/jobs/pipelineSteps.js';
import { makeTmpDir, removeDir } from '../helpers.js';

let dir: string;
beforeEach(async () => { dir = await makeTmpDir(); });
afterEach(() => removeDir(dir));

const ok = { exitCode: 0, aborted: false, timedOut: false, spawnError: null };

describe('checkResult', () => {
  it('うまく終わったら null', async () => {
    expect(await checkResult(ok, 'x', 1000, join(dir, 'log.txt'))).toBeNull();
  });

  it('標準出力を受け取れずに止めたときは、その理由とログの最後を添えて失敗にする', async () => {
    const log = join(dir, 'log.txt');
    await writeFile(log, 'ffmpeg said something\n');
    const res = await checkResult({ ...ok, exitCode: null, stdoutError: 'bad chunk' }, 'ffmpeg で左右の音量を読み取れませんでした', 1000, log);
    expect(res).toEqual({
      ok: false, aborted: false,
      error: { message: 'ffmpeg で左右の音量を読み取れませんでした（出力を読めませんでした: bad chunk）', exitCode: null, stderrTail: 'ffmpeg said something' },
    });
  });
});
