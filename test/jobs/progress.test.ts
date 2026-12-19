import { describe, expect, it } from 'vitest';
import { estimateProgress, SPEED } from '../../src/jobs/progress.js';
import { enterPhase, fail, finish, newJob } from '../../src/jobs/transitions.js';

const media = { kind: 'audio' as const, durationSec: 600, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 1 };
const T0 = new Date('2026-12-15T00:00:00.000Z');
const at = (sec: number) => T0.getTime() + sec * 1000;
const queued = newJob({ jobId: '0123456789abcdef', sourcePath: '/a.mp3', media, ownerPid: 1, now: T0 });
const transcribeTotal = SPEED.loadSec + media.durationSec / SPEED.realtimeFactor;

describe('estimateProgress', () => {
  it('is 0% while waiting', () => {
    expect(estimateProgress(queued, at(5))).toEqual({ percent: 0, remainingSec: null });
  });

  it('stays within the first 5% while converting', () => {
    const p = estimateProgress(enterPhase(queued, 'convert', T0), at(1000));
    expect(p.percent).toBe(5);
    expect(p.remainingSec).toBeCloseTo(transcribeTotal, 0);
  });

  it('grows with elapsed time while transcribing', () => {
    const rec = enterPhase(queued, 'transcribe', T0);
    const half = estimateProgress(rec, at(transcribeTotal / 2));
    expect(half.percent).toBe(52);
    expect(half.remainingSec).toBe(Math.round(transcribeTotal / 2));
  });

  it('never claims 100% before the job is really done', () => {
    const rec = enterPhase(queued, 'transcribe', T0);
    expect(estimateProgress(rec, at(transcribeTotal * 3))).toEqual({ percent: 99, remainingSec: 0 });
  });

  it('is 100% when done and has no figure when failed', () => {
    expect(estimateProgress(finish(queued, T0), at(1))).toEqual({ percent: 100, remainingSec: 0 });
    expect(estimateProgress(fail(queued, { message: 'x', exitCode: 1, stderrTail: '' }, T0), at(1)))
      .toEqual({ percent: null, remainingSec: null });
  });
});

describe('estimateProgress: 話者ごとに分けるジョブ（左と右の2回）', () => {
  const split = newJob({
    jobId: '0123456789abcdef', sourcePath: '/a.mp3', media: { ...media, channels: 2 }, ownerPid: 1, now: T0, split: 'left_right',
  });

  it('変換のあいだの残り時間に、左と右の2回分を入れる', () => {
    const p = estimateProgress(enterPhase(split, 'convert', T0), at(1000));
    expect(p.percent).toBe(5);
    expect(p.remainingSec).toBeCloseTo(transcribeTotal * 2, 0);
  });

  it('左のあいだは5〜52%で、残り時間に右の分も入れる', () => {
    const left = enterPhase(split, 'transcribe_left', T0);
    expect(estimateProgress(left, at(0))).toEqual({ percent: 5, remainingSec: Math.round(transcribeTotal * 2) });
    expect(estimateProgress(left, at(transcribeTotal / 2))).toEqual({ percent: 29, remainingSec: Math.round(transcribeTotal * 1.5) });
    expect(estimateProgress(left, at(transcribeTotal * 3))).toEqual({ percent: 52, remainingSec: Math.round(transcribeTotal) });
  });

  it('右のあいだは52〜99%で、左の終わりから戻らない', () => {
    const right = enterPhase(split, 'transcribe_right', T0);
    expect(estimateProgress(right, at(0))).toEqual({ percent: 52, remainingSec: Math.round(transcribeTotal) });
    expect(estimateProgress(right, at(transcribeTotal * 3))).toEqual({ percent: 99, remainingSec: 0 });
  });
});

describe('phaseTimeouts', () => {
  it('leaves five minutes for the first Core ML load, plus half the audio length', async () => {
    const { phaseTimeouts } = await import('../../src/jobs/pipelineSteps.js');
    expect(phaseTimeouts(10)).toEqual({ convertMs: 60_500, transcribeMs: 305_000 });
    expect(phaseTimeouts(3_600).transcribeMs).toBe(2_100_000);
  });
});
