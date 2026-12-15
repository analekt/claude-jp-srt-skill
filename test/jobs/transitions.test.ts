import { describe, expect, it } from 'vitest';
import { adopt, enterPhase, fail, finish, newJob, retry, withChild, withSource } from '../../src/jobs/transitions.js';
import type { JobRecord } from '../../src/jobs/record.js';

const media = { kind: 'audio' as const, durationSec: 60, width: null, height: null, fps: null, frameRate: null, rotation: 0 };
const T0 = new Date('2026-12-15T00:00:00.000Z');
const T1 = new Date('2026-12-15T00:00:10.000Z');
const T2 = new Date('2026-12-15T00:01:00.000Z');

const fresh = (): JobRecord => newJob({ jobId: '0123456789abcdef', sourcePath: '/a/talk.mp3', media, ownerPid: 10, now: T0 });

describe('job transitions', () => {
  it('creates a queued job', () => {
    expect(fresh()).toEqual({
      version: 1, jobId: '0123456789abcdef', sourcePath: '/a/talk.mp3', media, state: 'queued', phase: null,
      ownerPid: 10, childPid: null, sourceSize: null, sourceMtimeMs: null, attempt: 1, createdAt: T0.toISOString(), startedAt: null, phaseStartedAt: null,
      finishedAt: null, error: null,
    });
  });

  it('moves through the phases without touching the original record', () => {
    const q = fresh();
    const c = enterPhase(q, 'convert', T0);
    const t = enterPhase(c, 'transcribe', T1);
    const d = finish(t, T2);
    expect(q.state).toBe('queued');
    expect(c).toMatchObject({ state: 'running', phase: 'convert', startedAt: T0.toISOString(), phaseStartedAt: T0.toISOString() });
    expect(t).toMatchObject({ state: 'running', phase: 'transcribe', startedAt: T0.toISOString(), phaseStartedAt: T1.toISOString() });
    expect(d).toMatchObject({ state: 'done', phase: null, finishedAt: T2.toISOString(), error: null });
  });

  it('records the failure', () => {
    const f = fail(enterPhase(fresh(), 'transcribe', T0), { message: 'boom', exitCode: 1, stderrTail: 'tail' }, T1);
    expect(f).toMatchObject({ state: 'failed', phase: null, finishedAt: T1.toISOString(), error: { message: 'boom', exitCode: 1 } });
  });

  it('retry starts a failed job over as a new attempt', () => {
    const f = fail(enterPhase(fresh(), 'transcribe', T0), { message: 'boom', exitCode: 1, stderrTail: '' }, T1);
    const r = retry(f, 22);
    expect(r).toMatchObject({ state: 'queued', attempt: 2, ownerPid: 22, error: null, startedAt: null, finishedAt: null, phase: null });
  });

  it('adopt takes over a job whose owner died, keeping the attempt', () => {
    const running = enterPhase(fresh(), 'transcribe', T0);
    expect(adopt(running, 33)).toMatchObject({ state: 'queued', ownerPid: 33, attempt: 1, phase: null, startedAt: null });
  });

  it('remembers the running program, keeps it on adopt (to stop it), and forgets it when the job ends', () => {
    const r = withChild(enterPhase(fresh(), 'transcribe', T0), 4321);
    expect(r.childPid).toBe(4321);
    expect(adopt(r, 5).childPid).toBe(4321);
    expect(finish(r, T1).childPid).toBeNull();
    expect(fail(r, { message: 'x', exitCode: 1, stderrTail: '' }, T1).childPid).toBeNull();
    expect(withChild(r, null).childPid).toBeNull();
  });

  it('withSource remembers where the file is now, with its size and modification time', () => {
    expect(withSource(fresh(), '/b/moved.mp3').sourcePath).toBe('/b/moved.mp3');
    expect(withSource(fresh(), '/b/moved.mp3', { size: 9, mtimeMs: 123 })).toMatchObject({ sourceSize: 9, sourceMtimeMs: 123 });
  });

  it('newJob keeps the size and modification time it was given', () => {
    const rec = newJob({ jobId: '0123456789abcdef', sourcePath: '/a', media, ownerPid: 1, now: T0, stamp: { size: 5, mtimeMs: 7 } });
    expect(rec).toMatchObject({ sourceSize: 5, sourceMtimeMs: 7 });
  });

  it('returns frozen records', () => {
    expect(Object.isFrozen(fresh())).toBe(true);
    expect(Object.isFrozen(finish(fresh(), T1))).toBe(true);
  });
});
