/**
 * 番号付きの文 → SRT（jsub.py の build と check をまとめたもの）。
 * check は、書き出した SRT を読み直して行う（時刻がミリ秒に丸まった後の値で点検する）。
 */
import { parseJapanese, type PhraseParser } from './budoux.js';
import { checkReport, type CheckResult } from './check.js';
import { segment } from './layout.js';
import { assertBuildOptions, type BuildOptions } from './options.js';
import { buildPhrases, charsFromWords, type WordsSegment } from './phrases.js';
import { applyPunctuation, PROTOTYPE_PUNCTUATION } from './punctuation.js';
import { retime } from './retime.js';
import { readSrt, writeSrt } from './srtFile.js';

export interface BuiltSrt {
  readonly srt: string;
  readonly cueCount: number;
  /** 組み立てた直後の点検（試作の build のログに当たる） */
  readonly buildReport: CheckResult;
  /** 書き出した SRT の点検（試作の check に当たる） */
  readonly check: CheckResult;
}

export function buildSrt(
  segments: readonly WordsSegment[],
  o: BuildOptions,
  parse: PhraseParser = parseJapanese,
): BuiltSrt {
  assertBuildOptions(o);
  const phrases = buildPhrases(charsFromWords(segments), o, parse);
  // 句読点は、組んで表示時間を決めたあとで扱う（改行と分割の判断に「、」「。」を使うため）
  const timed = applyPunctuation(retime(segment(phrases, o), o), o.punctuation ?? PROTOTYPE_PUNCTUATION);
  const srt = writeSrt(timed);
  return { srt, cueCount: timed.length, buildReport: checkReport(timed, o), check: checkReport(readSrt(srt), o) };
}
