/**
 * 話者ごとに分けたジョブの build_srt で、話者ごとの SRT と修正一覧を書く。
 * 番号 n は、書く話者だけでなく左右の全部のファイル（名前_L・名前_R の SRT と修正一覧）が、無いか、このサーバーが書いたまま
 * 変わっていない、いちばん小さい番号にする。今回字幕を作らなかった話者の、その番号の前のファイルは片付け、
 * このサーバーが前に書いて残っているファイルは名前を知らせる（splitLeftovers）
 */
import { basename } from 'node:path';
import { writeWarnings } from './buildShared.js';
import { names, writeSubtitleSet, type SetWritten, type SubtitleTexts } from './outputPair.js';
import { chooseSpeakerPaths, speakerOutputPaths, type OutputLedger, type OutputPaths } from './outputs.js';
import { blockingFiles, numberOf, settleLeftovers } from './splitLeftovers.js';
import { SIDES, type Side } from './stereo/split.js';

export interface SpeakerTexts extends SubtitleTexts {
  readonly side: Side;
}

export interface WriteContext {
  readonly base: OutputPaths;
  readonly ledger: OutputLedger;
  readonly allowedDirs: readonly string[];
}

export interface SpeakersWritten {
  /** 書いた組（texts と同じ順）。何も書かなければ null */
  readonly written: SetWritten | null;
  readonly warnings: readonly string[];
}

/** 同じ名前のファイルを消さないために、番号つきの名前で書いたとき：その前の番号を使えなくしたファイルの名前を知らせる */
async function renamedWarning(ctx: WriteContext, n: number, written: SetWritten): Promise<string[]> {
  if (n === 1) return [];
  const blockers = await blockingFiles(ctx.ledger, ctx.base, n);
  if (blockers.length === 0) return [];
  const after = written.outs.flatMap((p) => [p.srt, p.report]);
  return [
    `${names(blockers)} が、このサーバーの書いたものではない（または書いたあとで直された）ので、消さずに ${names(after)} に書きました`,
  ];
}

/** 何も書かないとき：左右とも使える番号の前のファイルを片付け、前に書いて残っているファイルを知らせる */
async function nothingToWrite(ctx: WriteContext): Promise<SpeakersWritten> {
  const full = await chooseSpeakerPaths(ctx.base, SIDES, await ctx.ledger.load()).catch(() => null);
  const n = full === null ? null : numberOf(ctx.base, SIDES[0]!, full[0]!.srt);
  return { written: null, warnings: await settleLeftovers(ctx.ledger, ctx.base, n, SIDES, []) };
}

/** 話者ごとの字幕を書き、今回字幕を作らなかった話者の前のファイルを片付ける */
export async function writeSpeakers(ctx: WriteContext, texts: readonly SpeakerTexts[]): Promise<SpeakersWritten> {
  if (texts.length === 0) return nothingToWrite(ctx);
  const sides = texts.map((t) => t.side);
  const skipped = SIDES.filter((s) => !sides.includes(s));
  const choose = async (known: ReadonlyMap<string, string>) => {
    const full = await chooseSpeakerPaths(ctx.base, SIDES, known);
    return sides.map((s) => full[SIDES.indexOf(s)]!);
  };
  const label = basename(speakerOutputPaths(ctx.base, sides[0]!).srt);
  const written = await writeSubtitleSet(ctx.ledger, choose, texts, ctx.allowedDirs, label);
  const n = numberOf(ctx.base, sides[0]!, written.outs[0]!.srt)!;
  // 今回書いたものと、名前を選び直す前に書いたもの（writeWarnings で知らせる）は、前に書いたものとして挙げない
  const exclude = [...written.outs.flatMap((p) => [p.srt, p.report]), ...written.abandoned];
  return {
    written,
    warnings: [
      ...(await renamedWarning(ctx, n, written)),
      ...writeWarnings(written.abandoned, written.unrecorded, '字幕'),
      ...(await settleLeftovers(ctx.ledger, ctx.base, n, skipped, exclude)),
    ],
  };
}
