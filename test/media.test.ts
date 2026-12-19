import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  assertHorizontal, audioDurationOf, audioStreamArgs, demuxerFor, MediaInfoSchema, parseFrameRate, parseProbe, probeMedia,
} from '../src/media.js';

describe('demuxerFor', () => {
  it('fixes the reader by extension', () => {
    expect(demuxerFor('/a/x.mp3')).toBe('mp3');
    expect(demuxerFor('/a/x.WAV')).toBe('wav');
    expect(demuxerFor('/a/x.m4a')).toBe('mov');
    expect(demuxerFor('/a/x.mp4')).toBe('mov');
    expect(demuxerFor('/a/x.mkv')).toBeNull();
  });
});
import { FIXTURES } from './helpers.js';

const FFPROBE = process.env.COHERE_SRT_FFPROBE ?? '/opt/homebrew/bin/ffprobe';
const audio = { codec_type: 'audio', channels: 2, disposition: { attached_pic: 0 } };
const video = (w: number, h: number, extra: Record<string, unknown> = {}) => ({
  codec_type: 'video', width: w, height: h, r_frame_rate: '30000/1001', disposition: { attached_pic: 0 }, ...extra,
});
const probe = (streams: unknown[], duration: string | null = '12.5') => ({
  streams, format: duration === null ? {} : { duration },
});
const codeOf = (fn: () => unknown) => {
  try { fn(); return 'ok'; } catch (e) { return (e as { code?: string }).code; }
};

describe('parseFrameRate', () => {
  it('reads fractions and whole numbers', () => {
    expect(parseFrameRate('30000/1001')).toBeCloseTo(29.97, 2);
    expect(parseFrameRate('25/1')).toBe(25);
    expect(parseFrameRate('24')).toBe(24);
  });
  it('returns null for 0/0 and junk', () => {
    expect(parseFrameRate('0/0')).toBeNull();
    expect(parseFrameRate(undefined)).toBeNull();
    expect(parseFrameRate('abc')).toBeNull();
  });
});

describe('parseProbe', () => {
  it('reads a landscape video', () => {
    const m = parseProbe(probe([video(1920, 1080), audio]));
    expect(m).toEqual({
      kind: 'video', durationSec: 12.5, width: 1920, height: 1080, fps: 29.97, frameRate: '30000/1001', rotation: 0, channels: 2,
    });
  });

  it('reads the channel count of the first audio stream (the one the transcription reads)', () => {
    expect(parseProbe(probe([{ ...audio, channels: 1 }, { ...audio, channels: 6 }])).channels).toBe(1);
    expect(parseProbe(probe([video(1920, 1080), { ...audio, channels: 2 }])).channels).toBe(2);
  });

  it('leaves the channel count unknown (null) when ffprobe does not give a usable one', () => {
    const { channels: _drop, ...noChannels } = audio;
    expect(parseProbe(probe([noChannels])).channels).toBeNull();
    expect(parseProbe(probe([{ ...audio, channels: 0 }])).channels).toBeNull();
  });

  it('reads media saved by v0.1.0 (no channel count) as unknown', () => {
    const old = { kind: 'audio', durationSec: 3, width: null, height: null, fps: null, frameRate: null, rotation: 0 };
    expect(MediaInfoSchema.parse(old).channels).toBeNull();
  });

  it('treats cover art in an mp3 as audio, not video', () => {
    const m = parseProbe(probe([audio, { ...video(300, 300), disposition: { attached_pic: 1 } }]));
    expect(m).toMatchObject({ kind: 'audio', width: null, height: null, fps: null });
  });

  it('swaps width and height for a 90° display rotation (side data)', () => {
    const m = parseProbe(probe([video(1920, 1080, { side_data_list: [{ rotation: -90 }] }), audio]));
    expect(m).toMatchObject({ width: 1080, height: 1920, rotation: -90 });
  });

  it('honours the older rotate tag', () => {
    const m = parseProbe(probe([video(1920, 1080, { tags: { rotate: '270' } }), audio]));
    expect(m).toMatchObject({ width: 1080, height: 1920, rotation: 270 });
  });

  it('keeps width and height for a 180° rotation', () => {
    const m = parseProbe(probe([video(1920, 1080, { side_data_list: [{ rotation: 180 }] }), audio]));
    expect(m).toMatchObject({ width: 1920, height: 1080 });
  });

  it('falls back to the audio stream duration', () => {
    const m = parseProbe(probe([{ ...audio, duration: '3.25' }], null));
    expect(m.durationSec).toBe(3.25);
  });

  it('keeps the length of the first audio stream, which can be shorter than the file (video)', () => {
    const m = parseProbe(probe([video(1920, 1080), { ...audio, duration: '9.75' }, { ...audio, duration: '20' }], '30'));
    expect(m).toMatchObject({ durationSec: 30, audioDurationSec: 9.75 });
    expect(audioDurationOf(m)).toBe(9.75);
    const audioOnly = parseProbe(probe([{ ...audio, duration: '3.25' }], '3.3'));
    expect(audioOnly).toMatchObject({ kind: 'audio', durationSec: 3.3, audioDurationSec: 3.25 });
  });

  it('falls back to the file length when the audio stream has no usable length (and for records saved before)', () => {
    const m = parseProbe(probe([video(1920, 1080), { ...audio, duration: 'N/A' }], '30'));
    expect(m).not.toHaveProperty('audioDurationSec');
    expect(audioDurationOf(m)).toBe(30);
    const old = { kind: 'audio', durationSec: 3, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels: 2 };
    expect(audioDurationOf(MediaInfoSchema.parse(old))).toBe(3);
  });

  it('uses avg_frame_rate when r_frame_rate is unusable', () => {
    const m = parseProbe(probe([video(1280, 720, { r_frame_rate: '0/0', avg_frame_rate: '25/1' }), audio]));
    expect(m).toMatchObject({ fps: 25, frameRate: '25/1' });
  });

  it('rejects a file without audio', () => {
    expect(codeOf(() => parseProbe(probe([video(1280, 720)])))).toBe('unsupported_format');
  });

  it('rejects a file whose length cannot be read', () => {
    expect(codeOf(() => parseProbe(probe([audio], null)))).toBe('unsupported_format');
  });

  it('rejects output that is not ffprobe JSON', () => {
    expect(codeOf(() => parseProbe('nope'))).toBe('unsupported_format');
    expect(codeOf(() => parseProbe({ streams: 'x' }))).toBe('unsupported_format');
  });
});

describe('audioStreamArgs', () => {
  it('picks the first audio stream (the one parseProbe reads the channels and length of)', () => {
    expect(audioStreamArgs()).toEqual(['-map', '0:a:0']);
  });
});

describe('assertHorizontal', () => {
  const base = { durationSec: 1, fps: 30, frameRate: '30/1', rotation: 0, channels: 2 };
  it('stops a portrait video with vertical_video', () => {
    expect(codeOf(() => assertHorizontal({ ...base, kind: 'video', width: 1080, height: 1920 }))).toBe('vertical_video');
  });
  it('lets landscape, square and audio through', () => {
    expect(codeOf(() => assertHorizontal({ ...base, kind: 'video', width: 1920, height: 1080 }))).toBe('ok');
    expect(codeOf(() => assertHorizontal({ ...base, kind: 'video', width: 1080, height: 1080 }))).toBe('ok');
    expect(codeOf(() => assertHorizontal({ ...base, kind: 'audio', width: null, height: null, fps: null, frameRate: null }))).toBe('ok');
  });
});

describe('probeMedia (real ffprobe on generated fixtures)', () => {
  const at = (name: string) => probeMedia(join(FIXTURES, name), FFPROBE);

  it('reads the landscape mp4', async () => {
    await expect(at('landscape.mp4')).resolves.toMatchObject({ kind: 'video', width: 1920, height: 1080, frameRate: '30000/1001' });
  });
  it('sees the rotated phone video as portrait', async () => {
    await expect(at('rotated.mp4')).resolves.toMatchObject({ width: 1080, height: 1920 });
  });
  it('reads the portrait mp4', async () => {
    await expect(at('portrait.mp4')).resolves.toMatchObject({ width: 1080, height: 1920, fps: 30 });
  });
  it('reads the mp3 with cover art as audio', async () => {
    await expect(at('cover.mp3')).resolves.toMatchObject({ kind: 'audio' });
  });
  it('reads m4a and wav', async () => {
    const m = await at('audio.m4a');
    expect(m.kind).toBe('audio');
    expect(m.durationSec).toBeGreaterThan(6);
    await expect(at('audio.wav')).resolves.toMatchObject({ kind: 'audio' });
  });
  it('reads how many channels the audio has', async () => {
    await expect(at('audio.wav')).resolves.toMatchObject({ channels: 1 });
    await expect(at('stereo_two_speakers.mp3')).resolves.toMatchObject({ kind: 'audio', channels: 2 });
    await expect(at('stereo_right_silent.wav')).resolves.toMatchObject({ channels: 2 });
    // 音声のトラックが2本あっても、見るのは1本目（モノラル）
    await expect(at('two_tracks.mp4')).resolves.toMatchObject({ channels: 1 });
  });
  it('rejects the video without audio and the broken file', async () => {
    await expect(at('noaudio.mp4')).rejects.toMatchObject({ code: 'unsupported_format' });
    await expect(at('broken.mp3')).rejects.toMatchObject({ code: 'unsupported_format' });
  });
  it('refuses a playlist disguised as mp3, which could pull in files outside the allowed folders', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cohere-srt-m3u-'));
    try {
      const fake = join(dir, 'playlist.mp3');
      await writeFile(fake, `#EXTM3U\n#EXTINF:6,\n${join(FIXTURES, 'audio.wav')}\n#EXT-X-ENDLIST\n`);
      await expect(probeMedia(fake, FFPROBE)).rejects.toMatchObject({ code: 'unsupported_format' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a missing ffprobe as unsupported_format with the reason', async () => {
    await expect(probeMedia(join(FIXTURES, 'audio.wav'), '/nonexistent/ffprobe'))
      .rejects.toMatchObject({ code: 'unsupported_format' });
  });

  it('stops when the request is cancelled, without blaming the file', async () => {
    await expect(probeMedia(join(FIXTURES, 'audio.wav'), FFPROBE, AbortSignal.abort()))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});
