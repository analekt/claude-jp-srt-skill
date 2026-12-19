import { describe, expect, it } from 'vitest';
import { enterPhase, finish, newJob } from '../src/jobs/transitions.js';
import type { StereoNote } from '../src/stereo/decide.js';
import { MIXED_WARNING } from '../src/stereo/messages.js';
import { proposalView, startView, statusView } from '../src/views.js';
import { AUDIO_MEDIA } from './helpers.js';

const T0 = new Date('2026-12-19T00:00:00.000Z');
const STEREO = { ...AUDIO_MEDIA, channels: 2 };
const mono = newJob({ jobId: '0123456789abcdef', sourcePath: '/m/a.mp3', media: AUDIO_MEDIA, ownerPid: 1, now: T0 });
const split = newJob({ jobId: '0123456789abcdef', sourcePath: '/m/a.mp3', media: STEREO, ownerPid: 1, now: T0, split: 'left_right' });
const TWO: StereoNote = { verdict: 'two_speakers', reason: '左と右に、別々の人の声が分かれて入っています', warning: null };
const ctx = { jobsAhead: null, waitingForLock: false, nowMs: T0.getTime() + 1_000 };

describe('startView', () => {
  it('分けないジョブは split: none、stereo: null で、今までどおりの文を返す', () => {
    const v = startView(mono, false);
    expect(v).toMatchObject({ split: 'none', stereo: null, media: { channels: 1 } });
    expect(v.message).toContain('文字起こしを受け付けました');
    expect(v.message).not.toContain('約2倍');
  });

  it('話者ごとに分けるジョブは、判定と、時間が約2倍かかることを返す', () => {
    const v = startView(split, false, null, TWO);
    expect(v).toMatchObject({ split: 'left_right', stereo: TWO, media: { channels: 2 } });
    expect(v.message).toContain('話者ごとの文字起こしを受け付けました');
    expect(v.message).toContain('約2倍');
  });

  it('うまく分けられないかもしれないときは、その注意を文にも入れる', () => {
    const v = startView(split, false, null, { verdict: 'mixed_stereo', reason: 'x', warning: MIXED_WARNING });
    expect(v.message).toContain(MIXED_WARNING);
  });

  it('残っていた結果を使うときも、話者ごとのものだと分かるようにする', () => {
    expect(startView(finish(split, T0), true, null, TWO).message).toContain('話者ごとの文字起こしが残っていた');
  });

  it('モデルのダウンロードがあるときも、時間が約2倍かかることを添える', () => {
    const v = startView(split, false, { downloadedBytes: 0, totalBytes: 4_341_786_917 }, TWO);
    expect(v.model_download_required).toBe(true);
    expect(v.message).toContain('ダウンロード');
    expect(v.message).toContain('約2倍');
  });
});

describe('proposalView', () => {
  it('ジョブを作らないので job_id を持たず、聞いてから呼び直すよう伝える', () => {
    const v = proposalView('/m/a.mp3', STEREO, TWO);
    expect(v).toEqual({
      state: 'needs_split_choice', source_path: '/m/a.mp3',
      media: { kind: 'audio', duration_sec: AUDIO_MEDIA.durationSec, width: null, height: null, fps: null, frame_rate: null, channels: 2 },
      stereo: TWO, message: expect.stringContaining('split: "none"'),
    });
    expect(v).not.toHaveProperty('job_id');
  });

  it('同じファイルの結果が残っていれば、呼び直すとすぐ返ることも伝える（前の会話で文字起こし済みでも聞くため）', () => {
    const { message } = proposalView('/m/a.mp3', STEREO, TWO);
    expect(message).toContain('この呼び出しでは、まだ文字起こしを始めていません');
    expect(message).toContain('同じファイルを同じ分け方で文字起こしした結果が残っていれば、呼び直すとすぐにその結果を返します');
  });
});

describe('statusView', () => {
  it('分けないジョブの文は今までどおり', () => {
    expect(statusView(enterPhase(mono, 'convert', T0), ctx).message).toBe('音声を文字起こし用に変換しています');
    const v = statusView(enterPhase(mono, 'transcribe', T0), ctx);
    expect(v).toMatchObject({ split: 'none' });
    expect(v.message).toMatch(/^文字起こし中です（約\d+%/);
  });

  it('話者ごとに分けるジョブは、いまどの段階か（左右に分ける・左・右）を伝える', () => {
    expect(statusView(enterPhase(split, 'convert', T0), ctx).message).toBe('音声を左右に分けて、文字起こし用に変換しています');
    const left = statusView(enterPhase(split, 'transcribe_left', T0), ctx);
    expect(left).toMatchObject({ split: 'left_right', phase: 'transcribe_left' });
    expect(left.message).toMatch(/^左の人の声を文字起こし中です（全体の約\d+%/);
    expect(left.message).toContain('このあと右の人の声');
    expect(statusView(enterPhase(split, 'transcribe_right', T0), ctx).message).toMatch(/^右の人の声を文字起こし中です（全体の約\d+%/);
    expect(statusView(finish(split, T0), ctx).message).toBe('左右の文字起こしが終わりました');
  });
});
