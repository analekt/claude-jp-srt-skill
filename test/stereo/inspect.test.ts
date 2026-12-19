import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { audioDurationOf, probeMedia } from '../../src/media.js';
import { inspectStereo, readFailureReason } from '../../src/stereo/inspect.js';
import { windowPlan } from '../../src/stereo/inspectMetrics.js';
import { FIXTURES, makeSpeechWithHum, makeTmpDir, removeDir } from '../helpers.js';

const FFMPEG = process.env.COHERE_SRT_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';
const run = promisify(execFile);

async function inspectFile(path: string, ffmpeg = FFMPEG, signal?: AbortSignal) {
  return inspectStereo(path, await probeMedia(path, FFPROBE), ffmpeg, signal);
}
const fixture = (name: string) => join(FIXTURES, name);

describe('inspectStereo (real ffmpeg on generated fixtures)', () => {
  let dir: string;
  let long: string;
  let six: string;
  let shortAudio: string;
  /** 空いた右に入れる一定のハムの大きさ（dBFS）：話し声と20dB以上離れたものと、近いもの */
  const HUM_DB = [-40, -25] as const;
  const humFile = (db: number) => join(dir, `speech_hum_${-db}dB.wav`);

  beforeAll(async () => {
    dir = await makeTmpDir();
    // 20秒より長いファイル（3か所を読む）：2人の素材を5回つなげた約69秒
    long = join(dir, 'long_two_speakers.mp3');
    const src = fixture('stereo_two_speakers.mp3');
    await run(FFMPEG, [
      '-v', 'error', '-y', ...[1, 2, 3, 4, 5].flatMap(() => ['-i', src]),
      '-filter_complex', '[0:a][1:a][2:a][3:a][4:a]concat=n=5:v=0:a=1[o]', '-map', '[o]', '-c:a', 'libmp3lame', '-b:a', '128k', long,
    ]);
    // 30秒の動画に、それより短い（約13.8秒の）ステレオの音声を付けた mp4
    shortAudio = join(dir, 'short_audio.mp4');
    await run(FFMPEG, [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:r=10:d=30', '-i', src,
      '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '128k', shortAudio,
    ]);
    // 5.1チャンネル（6チャンネル）の音声
    six = join(dir, 'six_channels.wav');
    await run(FFMPEG, [
      '-v', 'error', '-y', '-i', fixture('audio.wav'), '-af', 'pan=5.1|FL=c0|FR=c0|FC=c0|LFE=c0|BL=c0|BR=c0', '-c:a', 'pcm_s16le', six,
    ]);
    // 1人の声と、空いた右の一定のハム
    for (const db of HUM_DB) await makeSpeechWithHum(FFMPEG, humFile(db), db);
  });
  afterAll(() => removeDir(dir));

  it.each(HUM_DB)('calls one voice with a steady hum at %d dBFS on the other side one_side_silent, not two speakers', async (db) => {
    const r = await inspectFile(humFile(db));
    expect(r).toMatchObject({ verdict: 'one_side_silent', channels: 2, windows: 1, silentSides: ['R'] });
    expect(r.metrics?.right.peakAboveFloorDb).toBeLessThan(2);
    expect(Math.abs((r.metrics?.right.p99Db ?? 0) - db)).toBeLessThan(1);
  });

  it('finds two speakers, one on each side', async () => {
    const r = await inspectFile(fixture('stereo_two_speakers.mp3'));
    expect(r).toMatchObject({ verdict: 'two_speakers', channels: 2, windows: 1, silentSides: [] });
    expect(r.metrics?.spacingDb).toBeGreaterThan(25);
  });

  it('reads the windows of a long file once each (overlapping windows merged) and still finds two speakers', async () => {
    const r = await inspectFile(long);
    // 約69秒：[13.8,33.8] と、重なる2つをまとめた [34.5,69] の2回。重なる部分を2回数えない
    expect(r).toMatchObject({ verdict: 'two_speakers', windows: 2 });
    // 20秒＋34.5秒（10ms のフレームで約5450）。読む長さ（-t）を落とすと、ファイルの終わりまで読んでしまう
    expect(r.metrics?.frames).toBeGreaterThanOrEqual(5400);
    expect(r.metrics?.frames).toBeLessThanOrEqual(5500);
  });

  it('places the windows by the audio length, not the video length, when the audio of an mp4 is shorter', async () => {
    // 30秒の動画に、約13.8秒の2人の音声
    const r = await inspectFile(shortAudio);
    const media = await probeMedia(shortAudio, FFPROBE);
    expect(media.durationSec).toBeGreaterThan(29);
    expect(media.audioDurationSec).toBeLessThan(15);
    // 音声の長さが20秒以下なので、音声の頭から全体を1回だけ読む（動画の長さで決めると、音声の終わりを越えた区間になる）
    expect(r).toMatchObject({ verdict: 'two_speakers', windows: 1 });
    expect(r.metrics?.frames).toBeGreaterThan(1350);
    expect(r.metrics?.frames).toBeLessThan(1400);
  });

  it('calls a file with more than two channels not_stereo without reading the sound', async () => {
    await expect(inspectFile(six, '/nonexistent/ffmpeg')).resolves.toEqual({
      verdict: 'not_stereo', channels: 6, windows: 0, metrics: null, silentSides: [],
    });
  });

  /** 素材ごとの判定の数値（変えたら、ここが落ちる。dB は 0.05、割合と相関は 0.005 まで） */
  it.each([
    ['stereo_two_speakers.mp3', 'two_speakers', {
      frames: 1379, activeFrames: 1161, corr: 0.349, sideVsSumDb: -3.16, spacingDb: 29.78,
      ambiguousShare: 0, leftDominantShare: 0.5, rightDominantShare: 0.5, leftP99Db: -21.1, rightP99Db: -21.11,
    }],
    ['stereo_mixed.mp3', 'mixed_stereo', {
      frames: 1379, activeFrames: 1161, corr: 0.724, sideVsSumDb: -7.96, spacingDb: 14.72,
      ambiguousShare: 0, leftDominantShare: 0.5, rightDominantShare: 0.5, leftP99Db: -24.21, rightP99Db: -24.22,
    }],
    ['stereo_dual_mono.mp3', 'dual_mono', {
      frames: 689, activeFrames: 578, corr: 1, sideVsSumDb: -100, spacingDb: 0,
      ambiguousShare: 1, leftDominantShare: 0, rightDominantShare: 0, leftP99Db: -24, rightP99Db: -24,
    }],
    ['stereo_right_silent.wav', 'one_side_silent', {
      frames: 689, activeFrames: 579, corr: null, sideVsSumDb: 0, spacingDb: 0,
      ambiguousShare: 1, leftDominantShare: 0, rightDominantShare: 0, leftP99Db: -20.54, rightP99Db: -100,
    }],
  ] as const)('keeps the numbers it measures on %s', async (name, verdict, want) => {
    const r = await inspectFile(fixture(name));
    expect(r.verdict).toBe(verdict);
    const m = r.metrics;
    if (m === null) throw new Error('no metrics');
    expect({ frames: m.frames, activeFrames: m.activeFrames }).toEqual({ frames: want.frames, activeFrames: want.activeFrames });
    if (want.corr === null) expect(m.corr).toBeNull();
    else expect(m.corr).toBeCloseTo(want.corr, 2);
    expect(m.sideVsSumDb).toBeCloseTo(want.sideVsSumDb, 1);
    expect(m.spacingDb).toBeCloseTo(want.spacingDb, 1);
    expect(m.ambiguousShare).toBeCloseTo(want.ambiguousShare, 2);
    expect(m.leftDominantShare).toBeCloseTo(want.leftDominantShare, 2);
    expect(m.rightDominantShare).toBeCloseTo(want.rightDominantShare, 2);
    expect(m.left.p99Db).toBeCloseTo(want.leftP99Db, 1);
    expect(m.right.p99Db).toBeCloseTo(want.rightP99Db, 1);
  });

  it('tells mixed, dual mono and one silent side apart', async () => {
    await expect(inspectFile(fixture('stereo_mixed.mp3'))).resolves.toMatchObject({ verdict: 'mixed_stereo' });
    await expect(inspectFile(fixture('stereo_dual_mono.mp3'))).resolves.toMatchObject({ verdict: 'dual_mono' });
    await expect(inspectFile(fixture('stereo_right_silent.wav'))).resolves.toMatchObject({ verdict: 'one_side_silent', silentSides: ['R'] });
  });

  it('calls a mono file not_stereo without reading the sound', async () => {
    const r = await inspectFile(fixture('audio.wav'), '/nonexistent/ffmpeg');
    expect(r).toEqual({ verdict: 'not_stereo', channels: 1, windows: 0, metrics: null, silentSides: [] });
  });

  it('two mono audio tracks are not stereo', async () => {
    await expect(inspectFile(fixture('two_tracks.mp4'), '/nonexistent/ffmpeg')).resolves.toMatchObject({ verdict: 'not_stereo', channels: 1 });
  });

  it('stops when the request is cancelled', async () => {
    await expect(inspectFile(fixture('stereo_two_speakers.mp3'), FFMPEG, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('fails with a reason when ffmpeg cannot read the sound', async () => {
    await expect(inspectFile(fixture('stereo_two_speakers.mp3'), '/nonexistent/ffmpeg')).rejects.toThrow(/左右の音量を読み取れませんでした/);
  });

  it('says how ffmpeg failed without quoting its command line', async () => {
    const fake = join(dir, 'silent-fail-ffmpeg.sh');
    await writeFile(fake, '#!/bin/bash\nexit 1\n');
    await chmod(fake, 0o755);
    await expect(inspectFile(fixture('stereo_two_speakers.mp3'), fake)).rejects.toThrow(
      /^左右の音量を読み取れませんでした（ffmpeg: 終了コード 1）$/,
    );
  });

  it('stops the other reads as soon as one window fails', async () => {
    // 偽の ffmpeg：最初の区間だけすぐ失敗し、ほかの区間は自分の番号を書いて長く待つ
    const first = windowPlan(audioDurationOf(await probeMedia(long, FFPROBE)))[0]?.start.toFixed(3);
    const pids = join(dir, 'pids');
    const fake = join(dir, 'fake-ffmpeg.sh');
    await writeFile(fake, [
      '#!/bin/bash',
      `for a in "$@"; do if [ "$a" = "${first}" ]; then echo "broken window" >&2; exit 1; fi; done`,
      `echo $$ >> "${pids}"`,
      'exec sleep 10',
    ].join('\n'));
    await chmod(fake, 0o755);
    const t0 = Date.now();
    await expect(inspectFile(long, fake)).rejects.toThrow(/broken window/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, 300));
    const started = (await readFile(pids, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(Number);
    const alive = started.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    expect(alive).toEqual([]);
  });
});

describe('readFailureReason', () => {
  const file = '/Users/someone/収録/対談.mp3';
  const failed = (props: Record<string, unknown>) => Object.assign(new Error(`Command failed: /opt/homebrew/bin/ffmpeg -i ${file}`), props);

  it('says the read was stopped after the time limit', () => {
    expect(readFailureReason(failed({ killed: true, signal: 'SIGTERM', code: null, stderr: Buffer.alloc(0) }), file, 20_000))
      .toBe('20秒たっても読み終わらないので止めました');
  });

  it('gives the exit code when ffmpeg says nothing, never the command line', () => {
    expect(readFailureReason(failed({ killed: false, signal: null, code: 1, stderr: '' }), file)).toBe('終了コード 1');
  });

  it('quotes the first line ffmpeg wrote, with the file name instead of its full path', () => {
    const stderr = `\n${file}: Invalid data found when processing input\nmore`;
    expect(readFailureReason(failed({ killed: false, signal: null, code: 1, stderr }), file))
      .toBe('対談.mp3: Invalid data found when processing input');
  });

  it('names a signal, a program that could not start, and output too large to take', () => {
    expect(readFailureReason(failed({ killed: false, signal: 'SIGKILL', code: null, stderr: '' }), file)).toBe('SIGKILL で止まりました');
    expect(readFailureReason(Object.assign(new Error('spawn /x ENOENT'), { code: 'ENOENT' }), file)).toBe('起動できません（ENOENT）');
    expect(readFailureReason(Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), file))
      .toBe('読んだ音が多すぎて受け取れませんでした');
  });
});
