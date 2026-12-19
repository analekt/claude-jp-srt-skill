/**
 * 話者ごとに分けたジョブの build_srt で、前に書いた字幕と修正一覧を片付け、残ったものを知らせる。
 * - 今回の番号の、字幕を作らなかった話者のファイルは、このサーバーが書いたまま変わっていなければ消す
 *   （残しておくと、今回の字幕と合わない古いファイルを、今回のものと取り違えるため）
 * - それ以外に、このサーバーが前に書いたまま変わっていないファイル（どの番号・どちらの話者でも）は、消さずに1つの警告で名前を挙げる
 * 人のファイル（直されたもの・リンクに置き換えられたものを含む）は消さず、「要らなければ消して」とも言わない
 */
import { lstat, rm } from 'node:fs/promises';
import { log } from './log.js';
import { names } from './outputPair.js';
import { isOurs, MAX_CANDIDATES, speakerOutputPaths, type OutputLedger, type OutputPaths } from './outputs.js';
import { SIDE_LABEL } from './splitSkipped.js';
import { SIDES, type Side } from './stereo/split.js';

export interface LeftoverResult {
  /** 消したファイル */
  readonly removed: readonly string[];
  /** あったが、このサーバーのものではない（または消せなかった）ので残したファイル */
  readonly kept: readonly string[];
}

type Outcome = 'absent' | 'removed' | 'kept';

const exists = async (path: string) => (await lstat(path).catch(() => null)) !== null;

async function clearOne(path: string, known: ReadonlyMap<string, string>): Promise<Outcome> {
  if (!(await exists(path))) return 'absent';
  if (!(await isOurs(path, known))) return 'kept';
  try {
    await rm(path);
    return 'removed';
  } catch (e) {
    log.warn(`前に書いたファイルを消せませんでした: ${path}`, e);
    return 'kept';
  }
}

/** paths（今回の番号の、字幕を作らなかった話者のファイル）を片付ける */
export async function clearLeftovers(ledger: OutputLedger, paths: readonly string[]): Promise<LeftoverResult> {
  const known = await ledger.load();
  const outcomes: { path: string; outcome: Outcome }[] = [];
  for (const path of paths) outcomes.push({ path, outcome: await clearOne(path, known) });
  const pick = (o: Outcome) => outcomes.filter((x) => x.outcome === o).map((x) => x.path);
  return { removed: pick('removed'), kept: pick('kept') };
}

/** 片付けたことと、残した（前に書いたものではない）ファイルの警告。who は話者の名前（「右（R）」など） */
export function leftoverWarnings(r: LeftoverResult, who: string): string[] {
  return [
    ...(r.removed.length === 0 ? [] : [
      `${who}の人の字幕は今回は無いので、前に書いた ${names(r.removed)} を消しました（今回の字幕と取り違えないように）`,
    ]),
    ...(r.kept.length === 0 ? [] : [
      `${names(r.kept)} は、このサーバーの書いたものではない（または書いたあとで直された）ので消さずに残しました。`
        + `今回は${who}の人の字幕を作っていないので、今回の字幕とは合っていません`,
    ]),
  ];
}

/** 番号 n の、左右の SRT と修正一覧（SIDES の順） */
function filesAt(base: OutputPaths, n: number, sides: readonly Side[] = SIDES): string[] {
  return sides.flatMap((s) => {
    const p = speakerOutputPaths(base, s, n);
    return [p.srt, p.report];
  });
}

/** written（書いた SRT）の番号。話者ごとの名前でなければ null */
export function numberOf(base: OutputPaths, side: Side, srt: string): number | null {
  for (let n = 1; n <= MAX_CANDIDATES; n++) {
    if (speakerOutputPaths(base, side, n).srt === srt) return n;
  }
  return null;
}

/** n より小さい番号で、このサーバーのものではない（または書いたあとで直された）ため、その番号を使えなくしたファイル */
export async function blockingFiles(ledger: OutputLedger, base: OutputPaths, n: number): Promise<string[]> {
  const known = await ledger.load();
  const blockers: string[] = [];
  for (let m = 1; m < n; m++) {
    for (const path of filesAt(base, m)) {
      if ((await exists(path)) && !(await isOurs(path, known))) blockers.push(path);
    }
  }
  return blockers;
}

/**
 * このサーバーが前に書き、書いたまま変わっていないファイル（番号の順、左右の順）。exclude（今回書いたものなど）は除く。
 * 人が直したもの・置き換えたもの（リンクを含む）は人のファイルなので挙げない（番号を上げた理由としては renamedWarning が挙げる）
 */
export async function earlierFiles(ledger: OutputLedger, base: OutputPaths, exclude: readonly string[]): Promise<string[]> {
  const known = await ledger.load();
  const skip = new Set(exclude);
  const found: string[] = [];
  for (let n = 1; n <= MAX_CANDIDATES; n++) {
    for (const path of filesAt(base, n)) {
      if (!skip.has(path) && (await isOurs(path, known))) found.push(path);
    }
  }
  return found;
}

export function earlierWarning(files: readonly string[]): string[] {
  if (files.length === 0) return [];
  return [`前に書いた ${names(files)} が残っています（今回の字幕とは別物です）。要らなければ消してください`];
}

/**
 * 番号 n（使える番号が無ければ null）の、字幕を作らなかった話者 skipped のファイルを片付け、
 * このサーバーが前に書いたまま残っているファイル（exclude を除く）と合わせて、警告を返す
 */
export async function settleLeftovers(
  ledger: OutputLedger, base: OutputPaths, n: number | null, skipped: readonly Side[], exclude: readonly string[],
): Promise<string[]> {
  const cleared: { side: Side; result: LeftoverResult }[] = [];
  if (n !== null) {
    for (const side of skipped) cleared.push({ side, result: await clearLeftovers(ledger, filesAt(base, n, [side])) });
  }
  const earlier = await earlierFiles(ledger, base, exclude);
  // 前に書いたファイルは最後の1つの警告で挙げるので、話者ごとの警告では、それ以外（人のファイル）だけを挙げる
  const perSide = cleared.flatMap(({ side, result }) => leftoverWarnings(
    { removed: result.removed, kept: result.kept.filter((p) => !earlier.includes(p)) }, SIDE_LABEL[side],
  ));
  return [...perSide, ...earlierWarning(earlier)];
}
