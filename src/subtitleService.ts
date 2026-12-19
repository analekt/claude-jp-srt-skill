import { basename, dirname, join } from 'node:path';
import {
  checkView, fontView, frameRateOf, hasSplitEdits, punctuationOf, rejectedView, settingsView, sourceWarnings,
  SPLIT_EDITS_IGNORED, writeWarnings, type BuildRequest, type CheckView, type FontView, type RejectedView, type SettingsView,
} from './buildShared.js';
import { JobTextLoader, type JobText } from './jobText.js';
import type { JobRecord } from './jobs/record.js';
import type { JobStore } from './jobs/store.js';
import type { Config } from './config.js';
import { parseFrameRate } from './media.js';
import { writeSubtitlePair } from './outputPair.js';
import { OutputLedger, outputPaths, type OutputPaths, type Written } from './outputs.js';
import { resolveOutputDir } from './paths.js';
import { buildSplit, type SplitBuildView } from './splitBuild.js';
import type { SplitText } from './splitText.js';
import { buildSrt, type BuiltSrt } from './srt/build.js';
import { applyCorrections, correctionReport, type Applied } from './srt/corrections.js';
import { DEFAULT_BUILD_OPTIONS } from './srt/options.js';
import { speakerTextLines, textLines } from './srt/sentences.js';

export { ISSUES_LISTED, type BuildRequest } from './buildShared.js';
export type { SplitBuildView, SpeakerView } from './splitBuild.js';

/** get_text の1ページの既定の文の数と上限（150文で約8千字） */
export const TEXT_PAGE_SIZE = 150;
export const TEXT_PAGE_MAX = 300;

/**
 * get_text の1ページ。text は「番号<TAB>開始<TAB>終了<TAB>本文」の行。
 * 話者ごとに分けたジョブでは「番号<TAB>話者<TAB>開始<TAB>終了<TAB>本文<TAB>注」の行で、split に見出しで伝えることを添える
 */
export interface TextPage {
  readonly job_id: string;
  readonly total_sentences: number;
  readonly offset: number;
  readonly count: number;
  readonly next_offset: number | null;
  readonly text: string;
  readonly split?: { readonly notes: readonly string[] };
}

/** 1つのSRTにするジョブの build_srt の結果 */
export interface BuildView {
  readonly job_id: string;
  readonly srt_path: string;
  readonly report_path: string;
  readonly replaced_existing: { readonly srt: boolean; readonly report: boolean };
  readonly cue_count: number;
  readonly settings: SettingsView;
  readonly corrections: {
    readonly applied: number;
    readonly rejected: readonly RejectedView[];
    readonly review: number;
  };
  readonly check: CheckView;
  readonly font_size_max: FontView;
  readonly warnings: readonly string[];
  readonly message: string;
}

export interface SubtitleServiceDeps {
  readonly config: Pick<Config, 'allowedDirs'>;
  readonly store: JobStore;
  readonly loader?: JobTextLoader;
}

/** get_text と build_srt の中身（MCP の形には依らない） */
export class SubtitleService {
  private readonly loader: JobTextLoader;
  /** build_srt を1件ずつ動かす（同じ名前のファイルを同時に選んで書かないように） */
  private building: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SubtitleServiceDeps) {
    this.loader = deps.loader ?? new JobTextLoader(deps.store);
  }

  /** 番号付きの文を offset（0から数える）から limit 文だけ返す。1字ごとの時刻は返さない */
  async getText(jobId: string, offset = 0, limit = TEXT_PAGE_SIZE): Promise<TextPage> {
    const { segments, split } = await this.loader.load(jobId);
    const start = Math.max(0, Math.floor(offset));
    const size = Math.min(TEXT_PAGE_MAX, Math.max(1, Math.floor(limit)));
    const end = Math.min(segments.length, start + size);
    const page = {
      job_id: jobId,
      total_sentences: segments.length,
      offset: start,
      count: Math.max(0, end - start),
      next_offset: end < segments.length ? end : null,
    };
    if (split === null) return { ...page, text: textLines(segments.slice(start, end)) };
    return { ...page, text: speakerTextLines(split.segments.slice(start, end)), split: { notes: splitNotes(split) } };
  }

  /**
   * 修正を当てて字幕を組み、SRT と修正一覧を元のファイルの隣に書く（話者ごとに分けたジョブでは、話者ごとに書く）。
   * 修正は毎回、文字起こしの結果に当て直す（前に作った字幕には重ねない）
   */
  buildSrt(req: BuildRequest, signal?: AbortSignal): Promise<BuildView | SplitBuildView> {
    const next = this.building.then(() => this.build(req, signal));
    this.building = next.catch(() => undefined);
    return next;
  }

  /** 取り消されていたら、順番を待ったあとと書く前に止める（組み立ては1秒ほどなので、途中では止めない） */
  private async build(req: BuildRequest, signal?: AbortSignal): Promise<BuildView | SplitBuildView> {
    signal?.throwIfAborted();
    const text = await this.loader.load(req.jobId);
    const { allowedDirs } = this.deps.config;
    // 元のフォルダーが許可した場所にあることを、そこのファイルを調べる前に確かめる
    const dir = await resolveOutputDir(dirname(text.rec.sourcePath), allowedDirs);
    const base = outputPaths(join(dir, basename(text.rec.sourcePath)));
    const ledger = new OutputLedger(this.deps.store.paths(text.rec.jobId).outputs);
    if (text.split !== null) {
      return buildSplit({ req, rec: text.rec, segments: text.segments, split: text.split, base, ledger, allowedDirs, signal });
    }
    return this.buildMono(req, text, base, ledger, signal);
  }

  private async buildMono(
    req: BuildRequest, text: JobText, base: OutputPaths, ledger: OutputLedger, signal?: AbortSignal,
  ): Promise<BuildView> {
    const { rec, segments } = text;
    const fixed = applyCorrections(segments, req.corrections);
    const fps = parseFrameRate(frameRateOf(rec) ?? undefined);
    const built = buildSrt(fixed.segments, {
      ...DEFAULT_BUILD_OPTIONS, width: req.charsPerLine, lines: req.lines, fps, punctuation: punctuationOf(req),
    });
    const report = correctionReport({ name: base.stem, ...fixed, review: req.review });
    const sourceNotes = await sourceWarnings(rec);
    signal?.throwIfAborted();
    const pair = await writeSubtitlePair(ledger, base, { srt: built.srt, report }, this.deps.config.allowedDirs);
    const warnings = [
      ...sourceNotes,
      ...renamedWarning(base, pair.out),
      ...writeWarnings(pair.abandoned, pair.unrecorded, 'SRT'),
      ...(hasSplitEdits(req) ? [SPLIT_EDITS_IGNORED] : []),
    ];
    return buildView({ req, rec, fixed, built, srt: pair.srt, md: pair.report, warnings });
  }
}

const SIDE_NAME = { L: '左（L）', R: '右（R）' } as const;

/** 話者ごとに分けたジョブの get_text の見出しに添えること */
function splitNotes(split: SplitText): string[] {
  const missing = (['L', 'R'] as const).flatMap((s) => {
    const reason = split.missing[s];
    if (reason === 'no_speech') return [`${SIDE_NAME[s]}のマイクの話し声は、文字になりませんでした（文が無いので、speaker_overrides でその人に移さない限り字幕は作りません）。`];
    if (reason === 'all_bleed') return [`${SIDE_NAME[s]}のマイクの言葉は、すべて相手の声のかぶりと判定しました（文が無いので、speaker_overrides でその人に移さない限り字幕は作りません）。`];
    return [];
  });
  return [
    '話者は L＝左のマイクの人、R＝右のマイクの人。注の「かぶり?」は同じ言葉が相手の字幕にも出ているかもしれない文、'
      + '「あいづち?」は1秒以下の短い発話（相づちか、相手の言葉の切れ端）。',
    // 片側に話し声が無く2人を見分けられなかったときは、かぶりを除いていない（split.warnings で伝える）
    ...(split.attributed ? [
      '相手の声のかぶりと判定した言葉は、表に出していません（同じ言葉の繰り返しや、相づちが文の終わりに重なった所では、'
        + '言葉が抜けたり、相手の側に入ったりしていることがあります）。',
    ] : []),
    ...missing,
    ...split.warnings.map((w) => `${w}。`),
  ];
}

/** 同じ名前のファイルを消さないために、別の名前で書いたとき */
function renamedWarning(base: OutputPaths, out: OutputPaths): string[] {
  if (out.srt === base.srt) return [];
  return [
    `${basename(base.srt)} か ${basename(base.report)} が、このサーバーの書いたものではない（または書いたあとで直された）ので、`
    + `消さずに ${basename(out.srt)} と ${basename(out.report)} に書きました`,
  ];
}

interface ViewInput {
  readonly req: BuildRequest;
  readonly rec: JobRecord;
  readonly fixed: Applied;
  readonly built: BuiltSrt;
  readonly srt: Written;
  readonly md: Written;
  readonly warnings: readonly string[];
}

function buildView(v: ViewInput): BuildView {
  const rejected = rejectedView(v.fixed.rejected);
  const notes = rejected.length > 0 ? `適用できなかった修正が${rejected.length}件あります。` : '';
  return {
    job_id: v.rec.jobId,
    srt_path: v.srt.path,
    report_path: v.md.path,
    replaced_existing: { srt: v.srt.replaced, report: v.md.replaced },
    cue_count: v.built.cueCount,
    settings: settingsView(v.req, v.rec),
    corrections: { applied: v.fixed.applied.length, rejected, review: v.req.review.length },
    check: checkView(v.built.check),
    font_size_max: fontView(v.req, v.rec),
    warnings: v.warnings,
    message: `字幕を${v.built.cueCount}枚書き出しました。${notes}`,
  };
}

