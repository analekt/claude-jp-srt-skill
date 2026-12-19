/**
 * 話者ごとに分けたジョブの build_srt：修正を左右を並べた文に当て、drop・backchannels・speaker_overrides を当てたあと、
 * 話者ごとに字幕を組み、「名前_L.srt」「名前_L_修正一覧.md」「名前_R.srt」「名前_R_修正一覧.md」を同じ番号で書く（splitWrite）。
 * 字幕を作らなかった話者の文への修正・要確認・消した文は、もう一方の修正一覧に載せる（splitSkipped）
 */
import {
  checkView, fontView, frameRateOf, punctuationOf, rejectedView, settingsView, sourceWarnings,
  type BuildRequest, type CheckView, type FontView, type RejectedView, type SettingsView,
} from './buildShared.js';
import type { JobRecord } from './jobs/record.js';
import { parseFrameRate } from './media.js';
import type { SetWritten } from './outputPair.js';
import { speakerOutputPaths, type OutputLedger, type OutputPaths } from './outputs.js';
import { planSpeakers, removalReport, type EditRejected, type SpeakerPlan } from './splitPlan.js';
import { forSpeaker, SIDE_LABEL, skippedSection, type SkippedSection } from './splitSkipped.js';
import type { MissingReason, SplitText } from './splitText.js';
import { writeSpeakers } from './splitWrite.js';
import { buildSrt, type BuiltSrt } from './srt/build.js';
import { applyCorrections, correctionReport, type Applied, type Correction, type ReviewItem } from './srt/corrections.js';
import { DEFAULT_BUILD_OPTIONS } from './srt/options.js';
import type { Segment } from './srt/sentences.js';
import { SIDES, type Side } from './stereo/split.js';

/** 話者1人分の書き出し */
export interface SpeakerView {
  readonly srt_path: string;
  readonly report_path: string;
  readonly replaced_existing: { readonly srt: boolean; readonly report: boolean };
  readonly cue_count: number;
  /** その話者の文の数（drop などのあと） */
  readonly sentence_count: number;
  readonly corrections: { readonly applied: number; readonly rejected: number; readonly review: number };
  readonly check: CheckView;
}

export interface SplitBuildView {
  readonly job_id: string;
  readonly split: 'left_right';
  /** 書いた話者だけ（L＝左のマイクの人、R＝右のマイクの人） */
  readonly speakers: { readonly L?: SpeakerView; readonly R?: SpeakerView };
  /** 文が無いので書かなかった話者 */
  readonly skipped_speakers: readonly { readonly speaker: Side; readonly reason: string }[];
  readonly settings: SettingsView;
  readonly corrections: { readonly applied: number; readonly rejected: readonly RejectedView[]; readonly review: number };
  readonly edits: {
    readonly dropped: number;
    readonly backchannels_dropped: number;
    readonly moved: number;
    readonly rejected: readonly EditRejected[];
  };
  readonly font_size_max: FontView;
  readonly warnings: readonly string[];
  readonly message: string;
}

export interface SplitBuildInput {
  readonly req: BuildRequest;
  readonly rec: JobRecord;
  readonly segments: readonly Segment[];
  readonly split: SplitText;
  /** 元のファイルの隣の名前（1つのSRTのときの名前。話者ごとの名前はここから作る） */
  readonly base: OutputPaths;
  readonly ledger: OutputLedger;
  readonly allowedDirs: readonly string[];
  readonly signal?: AbortSignal;
}

/** 話者ごとの、組んだ字幕と修正一覧 */
interface SpeakerBuilt {
  readonly side: Side;
  readonly segments: readonly Segment[];
  readonly built: BuiltSrt;
  readonly report: string;
  readonly applied: number;
  readonly rejected: number;
  readonly review: number;
}

const otherSide = (s: Side): Side => (s === 'L' ? 'R' : 'L');

export async function buildSplit(input: SplitBuildInput): Promise<SplitBuildView> {
  const { req, rec, split } = input;
  const fixed = applyCorrections(input.segments, req.corrections);
  const plan = planSpeakers(fixed.segments, split.segments, {
    drop: req.drop ?? [], speakerOverrides: req.speakerOverrides ?? [], backchannels: req.backchannels ?? 'keep',
  });
  const fps = parseFrameRate(frameRateOf(rec) ?? undefined);
  const skippedSides = SIDES.filter((s) => plan.segments[s].length === 0);
  const sections = Object.fromEntries(SIDES.map((s) => [s, skippedSection(s, fixed, req.review, plan)])) as Record<Side, SkippedSection>;
  const builtAll = SIDES.filter((s) => !skippedSides.includes(s)).map((s) => {
    const extra = skippedSides.includes(otherSide(s)) ? sections[otherSide(s)].text : '';
    return buildSpeaker(s, input, fixed, plan, fps, extra);
  });
  const skipped = skippedSides.map((s) => ({ speaker: s, reason: skipReason(split.missing[s]) }));
  const sourceNotes = await sourceWarnings(rec);
  input.signal?.throwIfAborted();
  const { written, warnings: writeNotes } = await writeSpeakers(
    { base: input.base, ledger: input.ledger, allowedDirs: input.allowedDirs },
    builtAll.map((b) => ({ side: b.side, srt: b.built.srt, report: b.report })),
  );
  const warnings = [
    ...sourceNotes,
    // 片側に話し声が無く2人を見分けられなかったときは、かぶりを除かずにすべて残したことを、get_text の見出しと同じく伝える
    ...(split.attributed ? [] : split.warnings),
    ...unknownReview(req, plan),
    ...skipped.map((s) => `${SIDE_LABEL[s.speaker]}のマイクの人：その人の字幕はありません（${s.reason}）`),
    ...(builtAll.length === 0 ? [] : skippedSides.flatMap((s) => movedNotice(s, sections[s]))),
    ...writeNotes,
  ];
  return splitView({ input, fixed, plan, builtAll, written, skipped, warnings });
}

/** どの話者の修正一覧にも載せられない review（その番号の文が無い） */
function unknownReview(req: BuildRequest, plan: SpeakerPlan): string[] {
  const ids = [...new Set(req.review.filter((r) => !plan.finalSpeaker.has(r.id)).map((r) => r.id))];
  return ids.length === 0 ? [] : [`review の番号 ${ids.join('・')} の文が無いので、修正一覧に載せませんでした`];
}

/**
 * 字幕を作らなかった話者の修正などを、もう一方の修正一覧に載せたこと。
 * 番号を挙げるのは修正・要確認のある文だけにし、消した文は数だけにする（消した文は多いことがあり、警告が長くなりすぎる）
 */
function movedNotice(side: Side, section: SkippedSection): string[] {
  if (section.ids.length === 0) return [];
  const to = SIDE_LABEL[otherSide(side)];
  const what = [
    ...(section.itemIds.length > 0 ? [`文への修正・要確認（番号 ${section.itemIds.join('・')}）`] : []),
    ...(section.removedCount > 0 ? [`消した文（${section.removedCount}文）`] : []),
  ].join('と、');
  return [
    `${SIDE_LABEL[side]}の人の字幕は作らなかったので、その人の${what}は、${to}の修正一覧の「${SIDE_LABEL[side]}の人（字幕なし）」に載せました`,
  ];
}

function skipReason(missing: MissingReason | null): string {
  if (missing === 'no_speech') return 'そのマイクの話し声は、文字になりませんでした';
  if (missing === 'all_bleed') return 'そのマイクの言葉は、すべて相手の声のかぶりと判定しました';
  return 'drop・backchannels・speaker_overrides で、その人の文がなくなりました';
}

function buildSpeaker(
  side: Side, input: SplitBuildInput, fixed: Applied, plan: SpeakerPlan, fps: number | null, skippedText: string,
): SpeakerBuilt {
  const { req, base } = input;
  const segments = plan.segments[side];
  const built = buildSrt(segments, {
    ...DEFAULT_BUILD_OPTIONS, width: req.charsPerLine, lines: req.lines, fps, punctuation: punctuationOf(req),
  });
  const applied: readonly Correction[] = forSpeaker(fixed.applied, side, plan);
  const rejected = forSpeaker(fixed.rejected, side, plan);
  const review: readonly ReviewItem[] = forSpeaker(input.req.review, side, plan);
  const report = correctionReport({ name: speakerOutputPaths(base, side).stem, segments: fixed.segments, applied, rejected, review });
  const extras = [removalReport(side, plan, fixed.segments), skippedText].filter((t) => t !== '');
  return {
    side, segments, built, report: [report, ...extras].join('\n'),
    applied: applied.length, rejected: rejected.length, review: review.length,
  };
}

interface ViewInput {
  readonly input: SplitBuildInput;
  readonly fixed: Applied;
  readonly plan: SpeakerPlan;
  readonly builtAll: readonly SpeakerBuilt[];
  readonly written: SetWritten | null;
  readonly skipped: SplitBuildView['skipped_speakers'];
  readonly warnings: readonly string[];
}

function speakerView(b: SpeakerBuilt, file: SetWritten['files'][number]): SpeakerView {
  return {
    srt_path: file.srt.path,
    report_path: file.report.path,
    replaced_existing: { srt: file.srt.replaced, report: file.report.replaced },
    cue_count: b.built.cueCount,
    sentence_count: b.segments.length,
    corrections: { applied: b.applied, rejected: b.rejected, review: b.review },
    check: checkView(b.built.check),
  };
}

function splitView(v: ViewInput): SplitBuildView {
  const { req, rec } = v.input;
  const speakers = Object.fromEntries(v.builtAll.map((b, k) => [b.side, speakerView(b, v.written!.files[k]!)]));
  const rejected = rejectedView(v.fixed.rejected);
  const edits = {
    dropped: v.plan.removed.filter((r) => r.reason === 'drop').length,
    backchannels_dropped: v.plan.removed.filter((r) => r.reason === 'backchannel').length,
    moved: v.plan.moved.length,
    rejected: v.plan.rejected,
  };
  const counts = { ...edits, applied: v.fixed.applied.length, review: req.review.length };
  return {
    job_id: rec.jobId,
    split: 'left_right',
    speakers,
    skipped_speakers: v.skipped,
    settings: settingsView(req, rec),
    corrections: { applied: v.fixed.applied.length, rejected, review: req.review.length },
    edits,
    font_size_max: fontView(req, rec),
    warnings: v.warnings,
    message: splitMessage(v.builtAll, rejected.length, counts),
  };
}

interface MessageCounts {
  readonly dropped: number;
  readonly backchannels_dropped: number;
  readonly applied: number;
  readonly review: number;
  readonly rejected: readonly EditRejected[];
}

/** 何も書かなかったとき：消した文の数と、どの修正一覧にも載らなかった修正・要確認の数 */
function nothingWritten(c: MessageCounts): string {
  const removed = [
    ...(c.dropped > 0 ? [`drop で${c.dropped}文`] : []),
    ...(c.backchannels_dropped > 0 ? [`backchannels で${c.backchannels_dropped}文`] : []),
  ];
  const parts = [
    ...(removed.length > 0 ? [`${removed.join('、')}を消しました`] : []),
    ...(c.applied + c.review > 0 ? [`修正${c.applied}件・要確認${c.review}件は、どの修正一覧にも載っていません`] : []),
  ];
  const detail = parts.length > 0 ? `（${parts.join('。')}）` : '';
  return `左右とも字幕にする文が残らなかったので、何も書き出しませんでした${detail}。`;
}

function splitMessage(builtAll: readonly SpeakerBuilt[], rejected: number, c: MessageCounts): string {
  const notes = [
    ...(rejected > 0 ? [`適用できなかった修正が${rejected}件あります。`] : []),
    ...(c.rejected.length > 0 ? [`当てられなかった drop・speaker_overrides の指定が${c.rejected.length}件あります。`] : []),
  ].join('');
  if (builtAll.length === 0) return `${nothingWritten(c)}${notes}`;
  const each = builtAll.map((b) => `${SIDE_LABEL[b.side]}の人の字幕を${b.built.cueCount}枚`).join('、');
  return `話者ごとに、${each}書き出しました。${notes}`;
}
