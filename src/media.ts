import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { describeError, SrtError } from './errors.js';
import { isExtension } from './launcher.js';
import { isExecutableFile } from './executable.js';

const run = promisify(execFile);
const PROBE_TIMEOUT_MS = 20_000;

export const MediaInfoSchema = z.object({
  kind: z.enum(['audio', 'video']),
  durationSec: z.number().positive(),
  /** 表示される向きでの幅・高さ（回転を当てたあと）。音声なら null */
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  fps: z.number().positive().nullable(),
  /** 「30000/1001」のような正確な値。フレームへの吸着に使う */
  frameRate: z.string().nullable(),
  rotation: z.number(),
  /**
   * 1本目の音声のチャンネル数（2＝ステレオ）。話者ごとに分けられるかの判定に使う。
   * 分からないとき（v0.1.0 が書いた記録など）は null
   */
  channels: z.number().int().positive().nullable().default(null),
  /**
   * 1本目の音声の長さ（秒）。動画より音声が短い mp4 では durationSec（ファイルの長さ）より短い。
   * 左右の判定で読む区間に使う。分からないとき（ffprobe が出さない、前の版が書いた記録）は無い
   */
  audioDurationSec: z.number().positive().optional(),
});
export type MediaInfo = z.infer<typeof MediaInfoSchema>;

const StreamSchema = z.object({
  codec_type: z.string(),
  channels: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  r_frame_rate: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  duration: z.string().optional(),
  disposition: z.object({ attached_pic: z.number().optional() }).partial().optional(),
  tags: z.object({ rotate: z.string().optional() }).partial().optional(),
  side_data_list: z.array(z.object({ rotation: z.number().optional() }).partial()).optional(),
});
type Stream = z.infer<typeof StreamSchema>;

const ProbeSchema = z.object({
  streams: z.array(StreamSchema),
  format: z.object({ duration: z.string().optional() }).partial().optional(),
});

/**
 * 拡張子に合わせて読み方（デマルチプレクサ）を固定する。
 * 中身から形式を推測させると、プレイリストなどに化けたファイルが、許可したフォルダの外を読みに行けてしまう。
 */
export function demuxerFor(path: string): 'mp3' | 'wav' | 'mov' | null {
  const ext = extname(path).toLowerCase();
  if (ext === '.mp3') return 'mp3';
  if (ext === '.wav') return 'wav';
  if (ext === '.mp4' || ext === '.m4a') return 'mov';
  return null;
}

/** ffmpeg・ffprobe の入力の前に置く引数：ローカルのファイルだけを、決めた形式で読む */
export function inputArgs(file: string): string[] {
  const demuxer = demuxerFor(file);
  if (demuxer === null) {
    throw new SrtError('unsupported_format', `対応していない形式です（${extname(file) || '拡張子なし'}）`);
  }
  return ['-protocol_whitelist', 'file', '-f', demuxer, '-i', file];
}

/**
 * 左右の判定（stereo/inspect.ts）と、左右に分ける変換（jobs/stereoPipeline.ts）が読む音声を選ぶ ffmpeg の引数。
 * 1本目の音声（0:a:0）で、parseProbe がチャンネル数（channels）と音声の長さ（audioDurationSec）を見るものと同じ。
 * 判定と変換が別々の音声を読まないよう、ここだけで決める。
 * 分けない変換（jobs/pipeline.ts）は、今までどおり -map を付けずに ffmpeg に選ばせる
 * （v0.1.0 からの結果を変えないため。音声が2本以上あって ffmpeg が2本目以降を選ぶファイルだけが、判定と違う音声になる）
 */
export function audioStreamArgs(): string[] {
  return ['-map', '0:a:0'];
}

/** 左右の判定で読む区間を決める長さ：1本目の音声の長さ（分からなければファイルの長さ）。動画より短い音声の終わりを越えて読まない */
export function audioDurationOf(media: MediaInfo): number {
  return media.audioDurationSec ?? media.durationSec;
}

/** ffmpeg と ffprobe がそろっているか。無ければ入れ方を添えて止める（入れたあとは、起動し直さなくても見つかる） */
export async function assertFfmpegReady(ffmpegPath: string, ffprobePath: string): Promise<void> {
  const checks = await Promise.all(
    [ffmpegPath, ffprobePath].map(async (p) => ((await isExecutableFile(p)) ? null : p)),
  );
  const missing = checks.filter((p): p is string => p !== null);
  if (missing.length > 0) {
    const elsewhere = isExtension() ? '' : 'ほかの場所なら COHERE_SRT_FFMPEG・COHERE_SRT_FFPROBE で指定します';
    throw new SrtError(
      'ffmpeg_not_found',
      `ffmpeg が見つかりません（${missing.join('、')}）。音声の読み取りに使うので、`
      + 'ターミナルで brew install ffmpeg を実行して入れてから、もう一度お試しください'
      + '（Homebrew が無ければ https://brew.sh の手順で先に入れます）。'
      + `/opt/homebrew/bin・/usr/local/bin・/usr/bin・PATH のフォルダを探しています。${elsewhere}`,
    );
  }
}

export async function probeMedia(file: string, ffprobePath: string, signal?: AbortSignal): Promise<MediaInfo> {
  const input = inputArgs(file);
  const args = [
    '-v', 'error',
    '-show_entries',
    'format=duration:stream=codec_type,channels,width,height,r_frame_rate,avg_frame_rate,duration'
      + ':stream_side_data=rotation:stream_tags=rotate:stream_disposition=attached_pic',
    '-of', 'json',
    ...input,
  ];
  let stdout: string;
  try {
    ({ stdout } = await run(ffprobePath, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal }));
  } catch (e) {
    // 呼び出しが取り消されただけなら、ファイルのせいにしない
    if ((e as Error).name === 'AbortError') throw e;
    throw new SrtError('unsupported_format', `音声を読み取れないファイルです（ffprobe: ${firstLine(describeError(e))}）`);
  }
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new SrtError('unsupported_format', 'ffprobe の出力を読み取れませんでした');
  }
  return parseProbe(json);
}

/** ffprobe の JSON から、判定に要る情報だけを取り出す */
export function parseProbe(raw: unknown): MediaInfo {
  const parsed = ProbeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SrtError('unsupported_format', 'ffprobe の出力が想定と違う形でした');
  }
  const { streams, format } = parsed.data;
  const audio = streams.filter((s) => s.codec_type === 'audio');
  if (audio.length === 0) {
    throw new SrtError('unsupported_format', '音声が入っていないファイルです');
  }
  const durationSec = toPositive(format?.duration) ?? toPositive(audio[0]?.duration);
  if (durationSec === null) {
    throw new SrtError('unsupported_format', '長さを読み取れないファイルです');
  }
  // 左右の判定と、左右に分ける変換は、1本目の音声（audioStreamArgs の 0:a:0）を読むので、そのチャンネル数と長さを見る。
  // 分けない変換は -map を付けずに ffmpeg に選ばせる（既定の印のある音声、その中でチャンネルの多いもの。audioStreamArgs を参照）
  const channels = channelCount(audio[0]);
  const audioDurationSec = toPositive(audio[0]?.duration);
  const audioLength = audioDurationSec === null ? {} : { audioDurationSec };

  const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (!video || !video.width || !video.height) {
    return { kind: 'audio', durationSec, width: null, height: null, fps: null, frameRate: null, rotation: 0, channels, ...audioLength };
  }
  const rotation = rotationOf(video);
  const quarterTurn = Math.abs(rotation) % 180 === 90;
  const frameRate = [video.r_frame_rate, video.avg_frame_rate].find((r) => parseFrameRate(r) !== null) ?? null;
  const fps = parseFrameRate(frameRate ?? undefined);
  return {
    kind: 'video',
    durationSec,
    width: quarterTurn ? video.height : video.width,
    height: quarterTurn ? video.width : video.height,
    fps: fps === null ? null : Math.round(fps * 1000) / 1000,
    frameRate,
    rotation,
    channels,
    ...audioLength,
  };
}

function channelCount(stream: Stream | undefined): number | null {
  const n = stream?.channels;
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : null;
}

/** 縦長の動画を止める。正方形と音声は通す */
export function assertHorizontal(info: MediaInfo): void {
  if (info.kind === 'video' && info.width !== null && info.height !== null && info.height > info.width) {
    throw new SrtError(
      'vertical_video',
      `縦動画（${info.width}×${info.height}）にはまだ対応していません。横動画（16:9）か音声を指定してください`,
    );
  }
}

export function parseFrameRate(text: string | undefined): number | null {
  if (!text) return null;
  const [num, den = '1'] = text.split('/');
  const value = Number(num) / Number(den);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function rotationOf(stream: Stream): number {
  const side = stream.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation;
  if (typeof side === 'number') return side;
  const tag = Number(stream.tags?.rotate);
  return Number.isFinite(tag) ? tag : 0;
}

function toPositive(text: string | undefined): number | null {
  const n = Number(text);
  return text !== undefined && Number.isFinite(n) && n > 0 ? n : null;
}

function firstLine(text: string): string {
  return text.split('\n').find((l) => l.trim().length > 0)?.slice(0, 200) ?? text;
}
