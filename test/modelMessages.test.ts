import { describe, expect, it } from 'vitest';
import {
  downloadAcceptedMessage, downloadFailureMessage, downloadStatusMessage, formatGb, notEnoughSpaceMessage,
} from '../src/modelMessages.js';

const TOTAL = 4_341_786_917;
const progress = (stage: 'downloading' | 'verifying' | 'retrying' | 'waiting_other', bytes: number, extra = {}) => ({
  stage, downloadedBytes: bytes, totalBytes: TOTAL, retryCount: 0, remainingSec: null, ...extra,
});

describe('model download messages', () => {
  it('formats sizes in GB with one decimal', () => {
    expect(formatGb(TOTAL)).toBe('4.3GB');
    expect(formatGb(1_234_000_000)).toBe('1.2GB');
    expect(formatGb(0)).toBe('0.0GB');
  });

  it('tells about the first download when nothing is there yet, and about the rest otherwise', () => {
    expect(downloadAcceptedMessage(125, 0, TOTAL)).toBe(
      '文字起こしを受け付けました（音声 2分5秒）。初回だけ、文字起こしのモデル（約4.3GB）をダウンロードしてから始めます。'
      + '回線によって数分〜30分ほどかかり、終わると自動で文字起こしに進みます。transcribe_status で終わるまで待ってください',
    );
    expect(downloadAcceptedMessage(125, 1_000_000_000, TOTAL)).toBe(
      '文字起こしを受け付けました（音声 2分5秒）。文字起こしのモデルのダウンロードの続き（残り約3.3GB）をしてから始めます。'
      + '終わると自動で文字起こしに進みます。transcribe_status で終わるまで待ってください',
    );
  });

  it('asks to free space, with the amounts', () => {
    expect(notEnoughSpaceMessage(5_000_000_000, 2_100_000_000)).toBe(
      'Macの空き容量が足りないため、文字起こしのモデル（約4.3GB）をダウンロードできません。'
      + 'あと約2.9GBの空きが要ります（いまの空きは約2.1GB）。ゴミ箱を空にするなどして空きを作ってから、transcribe_start をもう一度呼んでください',
    );
  });

  it('describes each stage of the download', () => {
    const after = '終わると自動で文字起こしに進みます';
    expect(downloadStatusMessage(progress('downloading', 1_300_000_000))).toBe(
      `文字起こしのモデルをダウンロードしています（1.3GB / 4.3GB、約29%）。${after}`,
    );
    expect(downloadStatusMessage(progress('downloading', 1_300_000_000, { remainingSec: 400 }))).toBe(
      `文字起こしのモデルをダウンロードしています（1.3GB / 4.3GB、約29%、残り約6分40秒の見積もり）。${after}`,
    );
    expect(downloadStatusMessage(progress('verifying', TOTAL))).toBe(
      `ダウンロードしたモデルのファイルを確かめています。${after}`,
    );
    expect(downloadStatusMessage(progress('retrying', 1_300_000_000, { retryCount: 3 }))).toBe(
      `モデルのダウンロードが途切れたので、続きからつなぎ直しています（1.3GB / 4.3GB、約29%、3回目）。${after}`,
    );
    expect(downloadStatusMessage(progress('waiting_other', 1_300_000_000))).toBe(
      `このMacのほかの Claude のアプリが、文字起こしのモデルをダウンロードしています（1.3GB / 4.3GB、約29%）。${after}`,
    );
  });

  it('never shows 100% before the files are checked', () => {
    expect(downloadStatusMessage(progress('downloading', TOTAL))).toContain('約99%');
  });

  it('explains each kind of failure and how to go on', () => {
    expect(downloadFailureMessage({ kind: 'network', downloadedBytes: 1_200_000_000 })).toBe(
      '文字起こしのモデルをダウンロードできませんでした（ダウンロードが進まない状態が続きました。回線か配布元の Hugging Face の不調です）。'
      + 'ダウンロードした1.2GBは残っているので、transcribe_start をもう一度呼ぶと続きから再開します',
    );
    expect(downloadFailureMessage({ kind: 'http', status: 403 })).toBe(
      '文字起こしのモデルをダウンロードできませんでした（配布元の Hugging Face が HTTP 403 を返しました）。'
      + '時間をおいて transcribe_start をもう一度呼んでください。続くときは拡張の作者に知らせてください',
    );
    expect(downloadFailureMessage({ kind: 'corrupt', path: 'vocab.json' })).toBe(
      '文字起こしのモデルをダウンロードできませんでした（vocab.json が2回壊れていました）。'
      + 'transcribe_start をもう一度呼ぶと、そのファイルを最初からダウンロードし直します',
    );
    expect(downloadFailureMessage({ kind: 'disk_full', needBytes: 900_000_000 })).toBe(
      '文字起こしのモデルをダウンロードできませんでした（Macの空き容量が足りません。あと約0.9GB要ります）。'
      + '空きを作ってから transcribe_start をもう一度呼ぶと、続きから再開します',
    );
    expect(downloadFailureMessage({ kind: 'unstable', downloadedBytes: 1_200_000_000 })).toBe(
      '文字起こしのモデルをダウンロードできませんでした（配布元から届くデータが合わず、ファイルを取り終えられませんでした。'
      + 'プロキシや回線の中継が、データを書き換えているかもしれません）。'
      + 'ダウンロードした1.2GBは残っているので、時間をおいて transcribe_start をもう一度呼ぶと続きから再開します',
    );
    expect(downloadFailureMessage({ kind: 'fs', dir: '/x/models', code: 'EACCES' })).toBe(
      '文字起こしのモデルをダウンロードできませんでした（モデルを置くフォルダーに書き込めません: /x/models、EACCES）',
    );
  });
});
