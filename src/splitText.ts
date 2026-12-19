/**
 * 話者ごとに分けたジョブ（split: "left_right"）の結果を読み、話者ごとの文にする。
 * speakers.json（version 2）・左右の文字起こし・左右の音量（levels.f64）を読み、単語ごとに、その人の声か相手の声のかぶりかを決め
 * （stereo/bleed の attribute）、残した単語だけの文字起こしを、1つのSRTのときと同じ convertRaw で文にする。
 * 元のファイルは読まない（文字起こしのあとで消されたり書き出し直されたりしていても、取り違えない）
 */
import { readFile } from 'node:fs/promises';
import { SrtError } from './errors.js';
import { readSpeakers, type SpeakersMark } from './jobs/speakers.js';
import type { JobPaths } from './jobs/store.js';
import { mergeSpeakers, type SpeakerSegment, type TimeSpan } from './splitNotes.js';
import { convertRaw } from './srt/convert.js';
import type { Segment } from './srt/sentences.js';
import { attribute, CalibrationError, type Attribution, type SideResult } from './stereo/bleed/attribute.js';
import { speakerRaw } from './stereo/bleed/speakerRaw.js';
import { readLevels, type Levels } from './stereo/levels.js';
import type { Side } from './stereo/split.js';

type PerSide<T> = { readonly [S in Side]: T };

/** その側の文が1つも無い理由。no_speech＝話し声が文字にならなかった、all_bleed＝言葉がすべて相手の声のかぶりだった */
export type MissingReason = 'no_speech' | 'all_bleed';

export interface SplitText {
  /** 時刻の順に並べ、通しの番号を振った文（話者と注つき） */
  readonly segments: readonly SpeakerSegment[];
  /** 文が1つも無い側と、その理由（文のある側は null） */
  readonly missing: PerSide<MissingReason | null>;
  /** 左右の音量の較正で気になったこと（日本語） */
  readonly warnings: readonly string[];
  /** 単語ごとに、その人の声か相手の声のかぶりかを決めたか（片側に話し声が無く2人を見分けられなかったときは false で、すべて残した） */
  readonly attributed: boolean;
}

const REDO = 'transcribe_start をもう一度呼んでください';

async function readMark(paths: JobPaths): Promise<SpeakersMark> {
  const mark = await readSpeakers(paths.speakers);
  if (mark === null) {
    throw new SrtError(
      'job_not_found',
      `話者ごとに分けた文字起こしの結果が、今の形ではありません（前の版のサーバーで作ったか、壊れています）。${REDO}（文字起こしし直します）`,
    );
  }
  return mark;
}

async function loadLevels(path: string, frames: number): Promise<Levels> {
  try {
    return await readLevels(path, frames);
  } catch (e) {
    throw new SrtError('job_not_found', `左右の音量の記録（levels.f64）を読めませんでした（${e instanceof Error ? e.message : String(e)}）。${REDO}`);
  }
}

/**
 * 単語ごとに、その人の声か相手の声のかぶりかを決める。左右の音量から2人を見分けられなければ、
 * 片側だけが空（話し声が無かった）のときは null（もう一方の言葉をすべて残す。oneSideText）、そうでなければ not_two_speakers
 */
function attributeOrFail(raws: PerSide<string>, levels: Levels, empty: PerSide<boolean>): Attribution | null {
  try {
    return attribute(raws.L, raws.R, levels);
  } catch (e) {
    if (!(e instanceof CalibrationError)) throw e;
    if (empty.L !== empty.R) return null;
    throw new SrtError(
      'not_two_speakers',
      '左右の音量の差から2人を見分けられませんでした（左右がほぼ同じ音か、片側に話し声がほとんどありません）。'
        + 'いつもどおり1つのSRTにするなら、split: "none" で transcribe_start を呼び直してください',
    );
  }
}

/** 較正の注意（英語の印）を、ユーザーに伝える日本語にする */
function calibrationWarning(w: string): string {
  const m = /^([LR]): bleed threshold >= MID$/.exec(w);
  if (m === null) return `左右の音量の較正: ${w}`;
  const side = m[1] === 'L' ? '左（L）' : '右（R）';
  return `${side}のマイクでは、本人の声と相手の声のかぶりの音量の差が小さいので、話者の判定がいつもより不確かです`;
}

interface SideSegments {
  readonly segments: readonly Segment[];
  readonly missing: MissingReason | null;
}

/** 残した単語だけの文字起こしを文にする。話し声が無かった側、言葉がすべてかぶりだった側は空 */
function sideSegments(raw: string, empty: boolean, result: SideResult): SideSegments {
  if (empty) return { segments: [], missing: 'no_speech' };
  const kept = speakerRaw(raw, result.kept);
  const segments = kept === '' ? [] : convertRaw(kept).segments;
  return { segments, missing: segments.length === 0 ? 'all_bleed' : null };
}

/** 左右の両方に残した単語（同じ言葉が両方の字幕に出るかもしれない）の時刻 */
function overlapSpans(result: SideResult): readonly TimeSpan[] {
  return result.rows.filter((r) => r.overlap && r.kept).map((r) => ({ start: r.start, end: r.end }));
}

export async function loadSplitText(paths: JobPaths): Promise<SplitText> {
  const mark = await readMark(paths);
  const read = (s: Side) => (mark.empty[s] ? Promise.resolve('') : readFile(paths.sides[s].raw, 'utf8'));
  const [rawL, rawR, levels] = await Promise.all([read('L'), read('R'), loadLevels(paths.levels, mark.frames)]);
  const raws = { L: rawL, R: rawR };
  const attr = attributeOrFail(raws, levels, mark.empty);
  if (attr === null) return oneSideText(raws, mark.empty.L ? 'R' : 'L');
  const per = (s: Side) => sideSegments(raws[s], mark.empty[s], attr.sides[s]);
  const sides = { L: per('L'), R: per('R') };
  const segments = mergeSpeakers(
    { L: sides.L.segments, R: sides.R.segments },
    { L: overlapSpans(attr.sides.L), R: overlapSpans(attr.sides.R) },
  );
  return Object.freeze({
    segments: Object.freeze(segments),
    missing: Object.freeze({ L: sides.L.missing, R: sides.R.missing }),
    warnings: Object.freeze(attr.calib.warnings.map(calibrationWarning)),
    attributed: true,
  });
}

const SIDE_LABEL: PerSide<string> = { L: '左（L）', R: '右（R）' };

/**
 * 片側に話し声が無く、左右の音量から2人を見分けられなかったとき：話し声のある側（side）の言葉を、
 * かぶりを除かずにすべて残す（1つのSRTのときと同じ文）。両方に残した単語は無いので「かぶり?」は付けない
 */
function oneSideText(raws: PerSide<string>, side: Side): SplitText {
  const other: Side = side === 'L' ? 'R' : 'L';
  const own = convertRaw(raws[side]).segments;
  const sides = side === 'L' ? { L: own, R: [] } : { L: [], R: own };
  const segments = mergeSpeakers(sides, { L: [], R: [] });
  const warning = `左右の音量の差から2人を見分けられませんでした（${SIDE_LABEL[other]}のマイクには、文字になる話し声がありません）。`
    + `${SIDE_LABEL[side]}のマイクの言葉は、相手の声のかぶりを除かずに、すべて残しました`;
  const missing = { [side]: own.length === 0 ? 'no_speech' : null, [other]: 'no_speech' } as PerSide<MissingReason | null>;
  return Object.freeze({
    segments: Object.freeze(segments),
    missing: Object.freeze(missing),
    warnings: Object.freeze([warning]),
    attributed: false,
  });
}
