import { basename } from 'node:path';
import { describeError, isSrtError, SrtError } from './errors.js';
import { log } from './log.js';
import { chooseOutputPaths, OutputConflict, writeOutput, type OutputLedger, type OutputPaths, type Written } from './outputs.js';

/** 書いている途中で人のファイルが現れたときに、名前を選び直す回数の上限 */
const WRITE_ATTEMPTS = 3;

export interface SubtitleTexts {
  readonly srt: string;
  readonly report: string;
}

export interface PairWritten {
  readonly out: OutputPaths;
  readonly srt: Written;
  readonly report: Written;
  /** 名前を選び直す前に書いてしまい、今回の SRT と対にならなかった修正一覧 */
  readonly abandoned: readonly string[];
  /** 書いたが、このサーバーが書いたことを記録できなかったファイル（次は人のファイルとみなし、別の名前に書く） */
  readonly unrecorded: readonly string[];
}

/** まとめて書いた字幕の組（話者ごとの SRT と修正一覧）。outs・files は texts と同じ順 */
export interface SetWritten {
  readonly outs: readonly OutputPaths[];
  readonly files: readonly { readonly srt: Written; readonly report: Written }[];
  /** 名前を選び直す前に書いてしまい、今回の組にならなかったファイル */
  readonly abandoned: readonly string[];
  /** 書いたが、このサーバーが書いたことを記録できなかったファイル */
  readonly unrecorded: readonly string[];
}

/** 名前を選ぶ。ledger の記録（このサーバーが書いたファイル）を受け取り、texts と同じ数の名前を返す */
export type ChooseSet = (known: ReadonlyMap<string, string>) => Promise<readonly OutputPaths[]>;

interface Recorded {
  readonly written: Written;
  readonly recorded: boolean;
}

interface PairRecorded {
  readonly srt: Recorded;
  readonly report: Recorded;
}

type Attempt =
  | { readonly kind: 'written'; readonly pairs: readonly PairRecorded[] }
  | { readonly kind: 'conflict'; readonly abandoned: readonly string[] };

type PairAttempt =
  | { readonly kind: 'written'; readonly pair: PairRecorded }
  | { readonly kind: 'conflict'; readonly abandoned: readonly string[] };

interface WriteContext {
  readonly ledger: OutputLedger;
  readonly known: ReadonlyMap<string, string>;
  readonly allowedDirs: readonly string[];
}

/**
 * SRT と修正一覧を、同じ番号の名前で書く。修正一覧を先に、SRT を後に書くので、
 * SRT が新しくなっていれば、修正一覧もそれに合っている。
 * 書いている途中で同じ名前に人のファイルが現れたら、名前を選び直して書き直す（人のファイルは上書きしない）
 */
export async function writeSubtitlePair(
  ledger: OutputLedger,
  base: OutputPaths,
  texts: SubtitleTexts,
  allowedDirs: readonly string[],
): Promise<PairWritten> {
  const choose: ChooseSet = async (known) => [await chooseOutputPaths(base, known)];
  const set = await writeSubtitleSet(ledger, choose, [texts], allowedDirs, basename(base.srt));
  const { srt, report } = set.files[0]!;
  return { out: set.outs[0]!, srt, report, abandoned: set.abandoned, unrecorded: set.unrecorded };
}

/**
 * 字幕の組（話者ごとの SRT と修正一覧）を、どれも同じ番号の名前で書く。組ごとに修正一覧を先に、SRT を後に書く。
 * 途中でどれかの名前に人のファイルが現れたら、全部の名前を選び直して、初めから書き直す。label はエラーに添える名前
 */
export async function writeSubtitleSet(
  ledger: OutputLedger,
  choose: ChooseSet,
  texts: readonly SubtitleTexts[],
  allowedDirs: readonly string[],
  label: string,
): Promise<SetWritten> {
  let abandoned: readonly string[] = [];
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    const known = await ledger.load();
    const outs = await choose(known);
    const result = await trySet({ ledger, known, allowedDirs }, outs, texts);
    if (result.kind === 'written') return setWritten(outs, result.pairs, abandoned);
    abandoned = [...abandoned, ...result.abandoned];
  }
  const left = abandoned.length > 0 ? `。途中で書いた ${names(abandoned)} は、使われていません` : '';
  throw new Error(`書いているあいだに同じ名前のファイルが何度も現れたので、書くのをやめました（${label}）${left}`);
}

function setWritten(outs: readonly OutputPaths[], pairs: readonly PairRecorded[], abandoned: readonly string[]): SetWritten {
  const unrecorded = pairs.flatMap((p) => [p.report, p.srt]).filter((r) => !r.recorded).map((r) => r.written.path);
  return { outs, files: pairs.map((p) => ({ srt: p.srt.written, report: p.report.written })), abandoned, unrecorded };
}

/** 組を順に書く。人のファイルに当たったら、そこまでに書いたファイルを abandoned にして止める */
async function trySet(ctx: WriteContext, outs: readonly OutputPaths[], texts: readonly SubtitleTexts[]): Promise<Attempt> {
  const pairs: PairRecorded[] = [];
  for (const [k, out] of outs.entries()) {
    const done = pairs.flatMap((p) => [p.report.written.path, p.srt.written.path]);
    const result = await tryPair(ctx, out, texts[k]!).catch((e: unknown) => {
      throw afterEarlier(done, e);
    });
    if (result.kind === 'conflict') return { kind: 'conflict', abandoned: [...done, ...result.abandoned] };
    pairs.push(result.pair);
  }
  return { kind: 'written', pairs };
}

async function tryPair(ctx: WriteContext, out: OutputPaths, texts: SubtitleTexts): Promise<PairAttempt> {
  const report = await unlessConflict(writeRecorded(ctx, out.report, texts.report));
  if (report === null) return { kind: 'conflict', abandoned: [] };
  const srt = await unlessConflict(writeRecorded(ctx, out.srt, texts.srt)).catch((e: unknown) => {
    throw afterReport(report.written.path, out.srt, e);
  });
  if (srt === null) return { kind: 'conflict', abandoned: [report.written.path] };
  return { kind: 'written', pair: { srt, report } };
}

/**
 * 書いて、このサーバーが書いたことを記録する。
 * 記録できなくても、書いたファイルはそのままにする（次に書くときは人のファイルとみなし、別の名前に書くだけ）
 */
async function writeRecorded(ctx: WriteContext, path: string, content: string): Promise<Recorded> {
  const written = await writeOutput(path, content, ctx.allowedDirs, ctx.known);
  const recorded = await ctx.ledger.record(written.path, content).then(
    () => true,
    (e: unknown) => {
      log.warn(`書いたファイルを記録できませんでした。次は別の名前に書きます: ${written.path}`, e);
      return false;
    },
  );
  return { written, recorded };
}

/** 人のファイルがあって書かなかったときは null。それ以外の失敗はそのまま投げる */
async function unlessConflict<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof OutputConflict) return null;
    throw e;
  }
}

/** 修正一覧を書いたあとで SRT を書けなかったことを、書いたファイルの名前を添えて知らせる */
function afterReport(reportPath: string, srtPath: string, e: unknown): Error {
  const message = `修正一覧（${basename(reportPath)}）は書きましたが、SRT（${basename(srtPath)}）を書けませんでした: ${describeError(e)}`;
  return withMessage(e, message);
}

/** 先の組を書いたあとで、後の組を書けなかったことを、先に書いたファイルの名前を添えて知らせる */
function afterEarlier(done: readonly string[], e: unknown): unknown {
  if (done.length === 0) return e;
  return withMessage(e, `先に ${names(done)} を書きましたが、続きを書けませんでした: ${describeError(e)}`);
}

function withMessage(e: unknown, message: string): Error {
  return isSrtError(e) ? new SrtError(e.code, message) : new Error(message, { cause: e });
}

export function names(paths: readonly string[]): string {
  return paths.map((p) => basename(p)).join('・');
}
