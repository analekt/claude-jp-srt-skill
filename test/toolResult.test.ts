import { describe, expect, it } from 'vitest';
import { SrtError } from '../src/errors.js';
import { ok, run, textResult } from '../src/toolResult.js';

describe('textResult', () => {
  it('本文は content だけで返し、structuredContent は付けない', () => {
    expect(textResult('1\t0:00:00.0\t0:00:01.0\t本文')).toStrictEqual({
      content: [{ type: 'text', text: '1\t0:00:00.0\t0:00:01.0\t本文' }],
    });
  });
});

describe('run', () => {
  it('成功した結果はそのまま返す', async () => {
    expect(await run('t', async () => ok({ a: 1 }))).toEqual(ok({ a: 1 }));
  });

  it('SrtError は種類と説明をそのまま返す', async () => {
    const res = await run('t', async () => {
      throw new SrtError('job_not_found', '見つかりません');
    });
    expect(res).toMatchObject({ isError: true, structuredContent: { error: 'job_not_found', message: '見つかりません' } });
  });

  it('想定外のエラーは internal_error にする', async () => {
    const res = await run('t', async () => {
      throw new Error('壊れた');
    });
    expect(res.structuredContent).toMatchObject({ error: 'internal_error' });
    expect(res.structuredContent?.['message']).toContain('壊れた');
  });

  it('取り消された呼び出しは、予期しないエラーではなく cancelled にする', async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await run('t', async () => {
      ac.signal.throwIfAborted();
      return ok({});
    });
    expect(res).toMatchObject({ isError: true, structuredContent: { error: 'cancelled' } });
  });
});
