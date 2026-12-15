import { stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Config } from './config.js';
import { fontSizeLimits } from './fontSize.js';
import { JobTextLoader } from './jobText.js';
import type { JobRecord } from './jobs/record.js';
import type { JobStore } from './jobs/store.js';
import { parseFrameRate } from './media.js';
import { names, writeSubtitlePair, type PairWritten } from './outputPair.js';
import { OutputLedger, outputPaths, type OutputPaths, type Written } from './outputs.js';
import { resolveOutputDir } from './paths.js';
import { buildSrt, type BuiltSrt } from './srt/build.js';
import { applyCorrections, correctionReport, type Applied, type Correction, type ReviewItem } from './srt/corrections.js';
import { DEFAULT_BUILD_OPTIONS } from './srt/options.js';
import { DEFAULT_PUNCTUATION, type PunctuationMode } from './srt/punctuation.js';
import { textLines } from './srt/sentences.js';

/** get_text の1ページの既定の文の数と上限（150文で約8千字） */
export const TEXT_PAGE_SIZE = 150;
export const TEXT_PAGE_MAX = 300;
/** build_srt が返す点検の問題の上限（全件は数百件になることがある） */
export const ISSUES_LISTED = 30;

/** get_text の1ページ。text は「番号<TAB>開始<TAB>終了<TAB>本文」の行 */
export interface TextPage {
  readonly job_id: string;
  readonly total_sentences: number;
  readonly offset: number;
  readonly count: number;
  readonly next_offset: number | null;
  readonly text: string;
}

export interface BuildRequest {
  readonly jobId: string;
  readonly lines: number;
  readonly charsPerLine: number;
  readonly corrections: readonly Correction[];
  readonly review: readonly ReviewItem[];
  /** 句読点の扱い。無いときは DEFAULT_PUNCTUATION（space） */
  readonly punctuation?: PunctuationMode;
}

export interface BuildView {
  readonly job_id: string;
  readonly srt_path: string;
  readonly report_path: string;
  readonly replaced_existing: { readonly srt: boolean; readonly report: boolean };
  readonly cue_count: number;
  readonly settings: {
    readonly lines: number;
    readonly chars_per_line: number;
    readonly frame_rate: string | null;
    readonly punctuation: PunctuationMode;
  };
  readonly corrections: {
    readonly applied: number;
    readonly rejected: readonly { id: number; before: string; after: string; reason: string }[];
    readonly review: number;
  };
  readonly check: { readonly summary: string; readonly issue_count: number; readonly issues: readonly string[]; readonly omitted: number };
  readonly font_size_max: {
    readonly fhd_1920: number;
    readonly uhd_3840: number;
    readonly source: { readonly width: number; readonly px: number } | null;
  };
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
    const { segments } = await this.loader.load(jobId);
    const start = Math.max(0, Math.floor(offset));
    const size = Math.min(TEXT_PAGE_MAX, Math.max(1, Math.floor(limit)));
    const page = segments.slice(start, start + size);
    const end = start + page.length;
    return {
      job_id: jobId,
      total_sentences: segments.length,
      offset: start,
      count: page.length,
      next_offset: end < segments.length ? end : null,
      text: textLines(page),
    };
  }

  /**
   * 修正を当てて字幕を組み、SRT と修正一覧を元のファイルの隣に書く。
   * 修正は毎回、文字起こしの結果に当て直す（前に作った字幕には重ねない）
   */
  buildSrt(req: BuildRequest, signal?: AbortSignal): Promise<BuildView> {
    const next = this.building.then(() => this.build(req, signal));
    this.building = next.catch(() => undefined);
    return next;
  }

  /** 取り消されていたら、順番を待ったあとと書く前に止める（組み立ては1秒ほどなので、途中では止めない） */
  private async build(req: BuildRequest, signal?: AbortSignal): Promise<BuildView> {
    signal?.throwIfAborted();
    const { rec, segments } = await this.loader.load(req.jobId);
    const { allowedDirs } = this.deps.config;
    // 元のフォルダーが許可した場所にあることを、そこのファイルを調べる前に確かめる
    const dir = await resolveOutputDir(dirname(rec.sourcePath), allowedDirs);
    const base = outputPaths(join(dir, basename(rec.sourcePath)));
    const fixed = applyCorrections(segments, req.corrections);
    const frameRate = rec.media.kind === 'video' ? rec.media.frameRate : null;
    const fps = parseFrameRate(frameRate ?? undefined);
    const punctuation = punctuationOf(req);
    const built = buildSrt(fixed.segments, {
      ...DEFAULT_BUILD_OPTIONS, width: req.charsPerLine, lines: req.lines, fps, punctuation,
    });
    const report = correctionReport({ name: base.stem, ...fixed, review: req.review });
    const sourceNotes = await sourceWarnings(rec);
    signal?.throwIfAborted();
    const ledger = new OutputLedger(this.deps.store.paths(rec.jobId).outputs);
    const pair = await writeSubtitlePair(ledger, base, { srt: built.srt, report }, allowedDirs);
    const warnings = [...sourceNotes, ...renamedWarning(base, pair.out), ...pairWarnings(pair)];
    return buildView({ req, rec, fixed, built, srt: pair.srt, md: pair.report, frameRate, warnings });
  }
}

function punctuationOf(req: BuildRequest): PunctuationMode {
  return req.punctuation ?? DEFAULT_PUNCTUATION;
}

/** 書いている途中で起きたこと（名前の選び直し、書いたことの記録の失敗） */
function pairWarnings(pair: PairWritten): string[] {
  const abandoned = pair.abandoned.length === 0 ? [] : [
    `書いている途中で同じ名前のファイルが現れたので、別の名前に書き直しました。先に書いた ${names(pair.abandoned)} は、今回の SRT と対になっていません`,
  ];
  const unrecorded = pair.unrecorded.length === 0 ? [] : [
    `${names(pair.unrecorded)} を書いたことを記録できなかったので、次に build_srt を呼ぶと、消さずに別の名前（_2 など）に書きます`,
  ];
  return [...abandoned, ...unrecorded];
}

/** 同じ名前のファイルを消さないために、別の名前で書いたとき */
function renamedWarning(base: OutputPaths, out: OutputPaths): string[] {
  if (out.srt === base.srt) return [];
  return [
    `${basename(base.srt)} か ${basename(base.report)} が、このサーバーの書いたものではない（または書いたあとで直された）ので、`
    + `消さずに ${basename(out.srt)} と ${basename(out.report)} に書きました`,
  ];
}

/** 文字起こしのあとで、元のファイルが無くなったり書き換えられたりしていないか */
async function sourceWarnings(rec: JobRecord): Promise<string[]> {
  const info = await stat(rec.sourcePath).catch(() => null);
  if (info === null) {
    return [`元のファイルが見つかりません（${rec.sourcePath}）。字幕は元のファイルがあったフォルダーに書きました`];
  }
  const sizeChanged = rec.sourceSize !== null && info.size !== rec.sourceSize;
  const timeChanged = rec.sourceMtimeMs !== null && info.mtimeMs !== rec.sourceMtimeMs;
  if (sizeChanged || timeChanged) {
    return ['文字起こしのあとで元のファイルが書き換えられています。字幕の時刻がずれていたら、transcribe_start からやり直してください'];
  }
  return [];
}

interface ViewInput {
  readonly req: BuildRequest;
  readonly rec: JobRecord;
  readonly fixed: Applied;
  readonly built: BuiltSrt;
  readonly srt: Written;
  readonly md: Written;
  readonly frameRate: string | null;
  readonly warnings: readonly string[];
}

function buildView(v: ViewInput): BuildView {
  const { issues, summary } = v.built.check;
  const font = fontSizeLimits(v.req.charsPerLine, v.rec.media.kind === 'video' ? v.rec.media.width : null);
  const rejected = v.fixed.rejected.map((c) => ({ id: c.id, before: c.before ?? '', after: c.after ?? '', reason: c.reason }));
  const notes = rejected.length > 0 ? `適用できなかった修正が${rejected.length}件あります。` : '';
  return {
    job_id: v.rec.jobId,
    srt_path: v.srt.path,
    report_path: v.md.path,
    replaced_existing: { srt: v.srt.replaced, report: v.md.replaced },
    cue_count: v.built.cueCount,
    settings: {
      lines: v.req.lines, chars_per_line: v.req.charsPerLine, frame_rate: v.frameRate, punctuation: punctuationOf(v.req),
    },
    corrections: { applied: v.fixed.applied.length, rejected, review: v.req.review.length },
    check: {
      summary,
      issue_count: issues.length,
      issues: issues.slice(0, ISSUES_LISTED),
      omitted: Math.max(0, issues.length - ISSUES_LISTED),
    },
    font_size_max: { fhd_1920: font.fhd, uhd_3840: font.uhd, source: font.source },
    warnings: v.warnings,
    message: `字幕を${v.built.cueCount}枚書き出しました。${notes}`,
  };
}
