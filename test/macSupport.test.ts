import { describe, expect, it } from 'vitest';
import { createMacCheck, macProblem, type MacFacts } from '../src/macSupport.js';

const facts = (over: Partial<MacFacts> = {}): MacFacts => ({
  platform: 'darwin',
  arch: 'arm64',
  darwinMajor: 23,
  armHardware: async () => true,
  ...over,
});

describe('macProblem（このMacで文字起こしができるか）', () => {
  it('Apple Siliconで macOS 14（Darwin 23）以降なら問題なし', async () => {
    expect(await macProblem(facts())).toBeNull();
    expect(await macProblem(facts({ darwinMajor: 27 }))).toBeNull();
  });

  it('Node が x64 でも、Apple Siliconの Mac（Rosetta）なら問題なし（同梱のプログラムは arm64 で動く）', async () => {
    expect(await macProblem(facts({ arch: 'x64', armHardware: async () => true }))).toBeNull();
  });

  it('Intel の Mac なら、Apple Siliconが要ると伝える', async () => {
    const msg = await macProblem(facts({ arch: 'x64', armHardware: async () => false }));
    expect(msg).toContain('Intel');
    expect(msg).toContain('Apple Silicon');
  });

  it('macOS 13（Darwin 22）以前なら、macOS 14 以降が要ると伝える', async () => {
    const msg = await macProblem(facts({ darwinMajor: 22 }));
    expect(msg).toContain('macOS 14');
    expect(msg).not.toContain('Intel');
  });

  it('Mac でなければ、Mac 専用だと伝える', async () => {
    expect(await macProblem(facts({ platform: 'linux' }))).toContain('Mac');
  });
});

describe('createMacCheck', () => {
  it('問題があれば unsupported_mac を投げる', async () => {
    const check = createMacCheck(facts({ arch: 'x64', armHardware: async () => false }));
    await expect(check()).rejects.toMatchObject({ code: 'unsupported_mac', message: expect.stringContaining('Apple Silicon') });
  });

  it('断ったときは覚えず、次の呼び出しでもう一度調べる（sysctl が一時的に失敗しても、ずっと断らない）', async () => {
    let calls = 0;
    const check = createMacCheck(facts({ arch: 'x64', armHardware: async () => { calls += 1; return calls > 1; } }));
    await expect(check()).rejects.toMatchObject({ code: 'unsupported_mac' });
    await expect(check()).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('ハードウェアを調べるのは最初の1回だけ', async () => {
    let calls = 0;
    const check = createMacCheck(facts({ arch: 'x64', armHardware: async () => { calls += 1; return true; } }));
    await check();
    await check();
    expect(calls).toBe(1);
  });
});
