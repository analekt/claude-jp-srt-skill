/**
 * 試作（cohere2words.py・jsub.py）が出した基準の読み込み。
 * 基準は scripts/golden/ のスクリプトで作る（作り方はスクリプトの冒頭に書いてある）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildOptions } from '../../src/srt/options.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const GOLDEN_DIR = join(HERE, '..', 'fixtures', 'golden');
export const SAMPLE_DIR = join(GOLDEN_DIR, 'sample');
/** 55分のサンプルの基準があるか（ない環境ではその試験を飛ばす） */
export const HAS_SAMPLE = existsSync(join(SAMPLE_DIR, 'cohere_raw.txt'));

export function golden<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN_DIR, name), 'utf8')) as T;
}

export function sampleText(name: string): string {
  return readFileSync(join(SAMPLE_DIR, name), 'utf8');
}

export function sampleJson<T>(name: string): T {
  return JSON.parse(sampleText(name)) as T;
}

/** jsub.py の argparse の値（snake_case） */
export interface PyOptions {
  readonly width: number;
  readonly lines: number;
  readonly max_dur: number;
  readonly min_dur: number;
  readonly min_chars: number;
  readonly hard_gap: number;
  readonly soft_gap: number;
  readonly lead: number;
  readonly tail: number;
  readonly max_early: number;
  readonly gap: number;
  readonly fps: number | null;
  readonly max_cps: number;
}

export function toOptions(o: PyOptions): BuildOptions {
  return {
    width: o.width,
    lines: o.lines,
    maxDur: o.max_dur,
    minDur: o.min_dur,
    minChars: o.min_chars,
    hardGap: o.hard_gap,
    softGap: o.soft_gap,
    lead: o.lead,
    tail: o.tail,
    maxEarly: o.max_early,
    gap: o.gap,
    fps: o.fps,
    maxCps: o.max_cps,
  };
}

export type PyChar = [string, number, number];

export interface PyWord {
  readonly w: string;
  readonly s: number;
  readonly e: number;
}

export interface PySegment {
  readonly id: number;
  readonly s: number;
  readonly e: number;
  readonly text: string;
  readonly words: PyWord[];
}

export interface PyDoc {
  readonly segments: PySegment[];
}
