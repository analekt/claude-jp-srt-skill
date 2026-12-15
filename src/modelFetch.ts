import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { hashModelFile } from './modelHash.js';
import { modelFileUrl, type ModelFile } from './modelManifest.js';

/** やり直しても直らない失敗 */
export type DownloadFailure =
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'disk_full' }
  | { readonly kind: 'fs'; readonly code: string; readonly dir: string };

/** 1回の試みの結果。retry の progressed は、.part が伸びたか（進まない試みが続いたら諦めるのに使う） */
export type FetchResult =
  | { readonly kind: 'done' }
  | { readonly kind: 'retry'; readonly reason: string; readonly progressed: boolean; readonly corrupt?: boolean }
  | { readonly kind: 'fatal'; readonly failure: DownloadFailure };

export interface FetchOptions {
  readonly modelDir: string;
  readonly baseUrl: string;
  /** 呼び出し元の取り消し（サーバーを止めるとき）。これで止まったときは AbortError を投げる */
  readonly signal: AbortSignal;
  /** これだけ何も届かなければ、接続を切ってやり直す（応答のヘッダーを待つあいだも数える） */
  readonly idleMs: number;
  /** 確かめる段階に入ったときに呼ぶ */
  readonly onVerifying?: () => void;
  /** 本文が届くたびに、届いたバイト数で呼ぶ（.part が伸びなくても、受け取った分を数えるため） */
  readonly onData?: (bytes: number) => void;
  /** 試験で書き込みの失敗を起こすため */
  readonly openWrite?: (path: string, flags: 'w' | 'a') => Writable;
}

const DONE: FetchResult = Object.freeze({ kind: 'done' });
const RETRY_STATUS = new Set([408, 425, 429]);
const DISK_FULL = new Set(['ENOSPC', 'EDQUOT']);
const NOT_WRITABLE = new Set(['EACCES', 'EROFS', 'EPERM']);

/** 送られてきたバイトが多すぎた（.part を捨てて最初から） */
class OverrunError extends Error {}

/**
 * モデルの1ファイルを、1回だけ取りにいく。.part に書き足し（Range で続きから）、大きさとハッシュを確かめてから正式な名前にする。
 * 失敗はやり直せるか（retry）・やり直しても無駄か（fatal）を返す。呼び出し元の取り消しだけは例外で返す
 */
export async function fetchOnce(spec: ModelFile, opts: FetchOptions): Promise<FetchResult> {
  const final = join(opts.modelDir, spec.path);
  const part = `${final}.part`;
  if ((await sizeOf(final)) === spec.size) return DONE;
  const before = (await sizeOf(part)) ?? 0;
  try {
    await mkdir(dirname(final), { recursive: true });
    if (before > spec.size) await rm(part, { force: true });
    if (before !== spec.size) {
      const got = await download(spec, part, before > spec.size ? 0 : before, opts);
      if (got !== null) return got;
    }
    return await verify(spec, part, final, opts);
  } catch (e) {
    if (opts.signal.aborted) throw e;
    if (e instanceof OverrunError) await rm(part, { force: true });
    return classify(e, final, before, await sizeOf(part));
  }
}

/** ダウンロードして .part をちょうどの大きさにする。できたら null、だめなら結果を返す */
async function download(spec: ModelFile, part: string, have: number, opts: FetchOptions): Promise<FetchResult | null> {
  const idle = idleTimer(opts.idleMs);
  try {
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    if (have > 0) headers.range = `bytes=${have}-`;
    const signal = AbortSignal.any([opts.signal, idle.signal]);
    const res = await fetch(modelFileUrl(opts.baseUrl, spec.path), { headers, redirect: 'follow', signal });
    const plan = await startOf(res, spec, have, part);
    if ('kind' in plan) {
      await res.body?.cancel().catch(() => undefined);
      return plan;
    }
    if (res.body === null) return retry('本文のない応答', false);
    const out = (opts.openWrite ?? defaultOpen)(part, plan.offset === 0 ? 'w' : 'a');
    const body = Readable.fromWeb(res.body as WebReadableStream<Uint8Array>);
    const received = (bytes: number) => {
      idle.touch();
      opts.onData?.(bytes);
    };
    await pipeline(body, bodyWindow(plan.skip, spec.size - plan.offset, received), out, { signal });
  } finally {
    idle.clear();
  }
  const now = (await sizeOf(part)) ?? 0;
  return now === spec.size ? null : retry(`途中で切れました（${now} / ${spec.size}）`, now > have);
}

/** 書き始める位置（.part の大きさ）と、本文の頭で読み飛ばすバイト数 */
interface WritePlan {
  readonly offset: number;
  readonly skip: number;
}

/** 応答から、書き始める位置を決める。続けられない応答なら、結果を返す */
async function startOf(res: Response, spec: ModelFile, have: number, part: string): Promise<WritePlan | FetchResult> {
  if (res.status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
    if (m && Number(m[1]) === have && Number(m[3]) === spec.size) return { offset: have, skip: 0 };
    await rm(part, { force: true });
    return retry(`続きの位置が合いません（${res.headers.get('content-range') ?? 'なし'}）`, false);
  }
  if (res.status === 200) {
    const length = res.headers.get('content-length');
    if (length !== null && Number(length) !== spec.size) return retry(`大きさが合いません（${length}）`, false);
    if (have === 0) return { offset: 0, skip: 0 };
    // 続きを頼んだのに全体が来た。大きさの分からない応答（ログイン画面など）では、手元の分を捨てない
    if (length === null) return retry('続きを頼んだのに、大きさの分からない応答が来ました', false);
    // 手元にある分を読み飛ばして、続きだけを書き足す（.part は消さない。中身は最後にハッシュで確かめる）
    return { offset: have, skip: have };
  }
  if (res.status === 416) {
    await rm(part, { force: true });
    return retry('続きの範囲を断られました', false);
  }
  if (RETRY_STATUS.has(res.status) || res.status >= 500) return retry(`HTTP ${res.status}`, false);
  return { kind: 'fatal', failure: { kind: 'http', status: res.status } };
}

async function verify(spec: ModelFile, part: string, final: string, opts: FetchOptions): Promise<FetchResult> {
  opts.onVerifying?.();
  if (!(await hashModelFile(part, spec, opts.signal))) {
    await rm(part, { force: true });
    return { kind: 'retry', reason: `${spec.path} のハッシュが合いません`, progressed: false, corrupt: true };
  }
  // 確かめた中身をディスクに書き切ってから名前を変える（あとは大きさしか見ないので、
  // 電源が落ちて中身の欠けたファイルが正式な名前で残ると、ずっと使ってしまう）
  await syncFile(part);
  await rename(part, final);
  await syncFile(dirname(final)).catch(() => undefined);
  return DONE;
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function classify(e: unknown, final: string, before: number, after: number | null): FetchResult {
  const code = (e as NodeJS.ErrnoException).code ?? '';
  if (DISK_FULL.has(code)) return { kind: 'fatal', failure: { kind: 'disk_full' } };
  if (NOT_WRITABLE.has(code)) return { kind: 'fatal', failure: { kind: 'fs', code, dir: dirname(final) } };
  const cause = (e as { cause?: { code?: string } }).cause?.code;
  const reason = [(e as Error).message ?? String(e), cause].filter(Boolean).join(' ');
  return retry(reason, (after ?? 0) > before);
}

function retry(reason: string, progressed: boolean): FetchResult {
  return { kind: 'retry', reason, progressed };
}

function defaultOpen(path: string, flags: 'w' | 'a'): Writable {
  return createWriteStream(path, { flags });
}

/**
 * 本文の頭の skip バイトを読み飛ばし、そのあと max バイトだけを通す（超えたら止める）。
 * 届くたびに知らせる（無通信の時計を戻す）
 */
function bodyWindow(skip: number, max: number, onChunk: (bytes: number) => void): Transform {
  let skipped = 0;
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      onChunk(chunk.length);
      const drop = Math.min(skip - skipped, chunk.length);
      skipped += drop;
      const rest = drop > 0 ? chunk.subarray(drop) : chunk;
      seen += rest.length;
      if (seen > max) return done(new OverrunError(`予定より多く届きました（${seen} > ${max}）`));
      done(null, rest.length > 0 ? rest : undefined);
    },
  });
}

interface IdleTimer {
  readonly signal: AbortSignal;
  readonly touch: () => void;
  readonly clear: () => void;
}

function idleTimer(ms: number): IdleTimer {
  const ctrl = new AbortController();
  const fire = () => ctrl.abort(new Error(`${Math.round(ms / 1000)}秒のあいだ何も届きませんでした`));
  let timer = setTimeout(fire, ms);
  return {
    signal: ctrl.signal,
    touch: () => {
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
    clear: () => clearTimeout(timer),
  };
}

async function sizeOf(path: string): Promise<number | null> {
  return stat(path).then((s) => s.size, () => null);
}
