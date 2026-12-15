import { basename } from 'node:path';
import { describeError, isSrtError, SrtError } from './errors.js';
import { log } from './log.js';
import { chooseOutputPaths, OutputConflict, writeOutput, type OutputLedger, type OutputPaths, type Written } from './outputs.js';

/** 書いている途中で人のファイルが現れたときに、名前を選び直す回数の上限 */
const WRITE_ATTEMPTS = 3;

export interface PairWritten {
  readonly out: OutputPaths;
  readonly srt: Written;
  readonly report: Written;
  /** 名前を選び直す前に書いてしまい、今回の SRT と対にならなかった修正一覧 */
  readonly abandoned: readonly string[];
  /** 書いたが、このサーバーが書いたことを記録できなかったファイル（次は人のファイルとみなし、別の名前に書く） */
  readonly unrecorded: readonly string[];
}

interface Recorded {
  readonly written: Written;
  readonly recorded: boolean;
}

type Attempt =
  | { readonly kind: 'written'; readonly srt: Recorded; readonly report: Recorded }
  | { readonly kind: 'conflict'; readonly abandoned: readonly string[] };

interface PairInput {
  readonly ledger: OutputLedger;
  readonly known: ReadonlyMap<string, string>;
  readonly out: OutputPaths;
  readonly srtText: string;
  readonly reportText: string;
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
  texts: { readonly srt: string; readonly report: string },
  allowedDirs: readonly string[],
): Promise<PairWritten> {
  let abandoned: readonly string[] = [];
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    const known = await ledger.load();
    const out = await chooseOutputPaths(base, known);
    const result = await tryPair({ ledger, known, out, srtText: texts.srt, reportText: texts.report, allowedDirs });
    if (result.kind === 'written') return pairWritten(out, result, abandoned);
    abandoned = [...abandoned, ...result.abandoned];
  }
  const left = abandoned.length > 0 ? `。途中で書いた ${names(abandoned)} は、使われていません` : '';
  throw new Error(`書いているあいだに同じ名前のファイルが何度も現れたので、書くのをやめました（${basename(base.srt)}）${left}`);
}

function pairWritten(out: OutputPaths, result: Extract<Attempt, { kind: 'written' }>, abandoned: readonly string[]): PairWritten {
  const unrecorded = [result.report, result.srt].filter((r) => !r.recorded).map((r) => r.written.path);
  return { out, srt: result.srt.written, report: result.report.written, abandoned, unrecorded };
}

async function tryPair(p: PairInput): Promise<Attempt> {
  const report = await unlessConflict(writeRecorded(p, p.out.report, p.reportText));
  if (report === null) return { kind: 'conflict', abandoned: [] };
  const srt = await unlessConflict(writeRecorded(p, p.out.srt, p.srtText)).catch((e: unknown) => {
    throw afterReport(report.written.path, p.out.srt, e);
  });
  if (srt === null) return { kind: 'conflict', abandoned: [report.written.path] };
  return { kind: 'written', srt, report };
}

/**
 * 書いて、このサーバーが書いたことを記録する。
 * 記録できなくても、書いたファイルはそのままにする（次に書くときは人のファイルとみなし、別の名前に書くだけ）
 */
async function writeRecorded(p: PairInput, path: string, content: string): Promise<Recorded> {
  const written = await writeOutput(path, content, p.allowedDirs, p.known);
  const recorded = await p.ledger.record(written.path, content).then(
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
  return isSrtError(e) ? new SrtError(e.code, message) : new Error(message, { cause: e });
}

export function names(paths: readonly string[]): string {
  return paths.map((p) => basename(p)).join('・');
}
