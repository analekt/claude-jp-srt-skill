import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { MODEL_REPO, MODEL_REVISION, type HashKind, type ModelFile } from '../src/modelManifest.js';

/** 試験で配るモデルのファイル */
export interface ServedFile {
  readonly path: string;
  readonly body: Buffer;
  readonly kind?: HashKind;
}

/** 配り方の切り替え（試験の途中で変えてよい） */
export interface ServeOptions {
  /** Range を無視して、いつも 200 で全体を返す */
  ignoreRange?: boolean;
  /** このパスのファイルは、1バイト変えて返す */
  corrupt?: ReadonlySet<string>;
  /** 最初の n 回の要求に、この状態コードを返す */
  failFirst?: { n: number; status: number };
  /** これだけ送ったら、送るのを止めて黙る（接続は閉じない） */
  stallAfterBytes?: number;
  /** 206 の Content-Range の始まりを1つずらす */
  wrongRangeStart?: boolean;
  /** 本体のあとに余分なバイトを付ける */
  extraBytes?: number;
  /** content-length を付けずに送る（chunked） */
  chunked?: boolean;
  /** どの要求にも、この中身を 200・content-length なしで返す（公衆 Wi-Fi のログイン画面のまね） */
  junkBody?: Buffer;
}

export interface SeenRequest {
  readonly server: 'origin' | 'cdn';
  readonly path: string;
  readonly range: string | undefined;
  readonly acceptEncoding: string | undefined;
}

export interface ModelServer {
  readonly baseUrl: string;
  readonly options: ServeOptions;
  readonly requests: SeenRequest[];
  close(): Promise<void>;
}

const PREFIX = `/${MODEL_REPO}/resolve/${MODEL_REVISION}/f16/`;

/** 一覧（ModelFile）を、配るファイルから作る */
export function makeManifest(files: readonly ServedFile[]): ModelFile[] {
  return files.map((f) => {
    const kind = f.kind ?? 'sha256';
    const hash = createHash(kind === 'sha256' ? 'sha256' : 'sha1');
    if (kind === 'gitsha1') hash.update(`blob ${f.body.length}\0`);
    return { path: f.path, size: f.body.length, kind, hash: hash.update(f.body).digest('hex') };
  });
}

/**
 * Hugging Face のまね。元のサーバーは、別のポートの「CDN」へ 302 で送る（本物も別のホストへ送る）。
 * CDN は Range に 206 で答え、範囲の外なら 416 を返す
 */
export async function startModelServer(files: readonly ServedFile[], options: ServeOptions = {}): Promise<ModelServer> {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const requests: SeenRequest[] = [];
  const sockets = new Set<Socket>();
  let cdnCount = 0;
  const seen = (server: SeenRequest['server'], path: string, req: IncomingMessage) => requests.push({
    server, path, range: req.headers.range, acceptEncoding: req.headers['accept-encoding'] as string | undefined,
  });

  const cdn = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '').replace(/^\/cdn\//, ''));
    seen('cdn', path, req);
    cdnCount += 1;
    if (options.failFirst && cdnCount <= options.failFirst.n) return void res.writeHead(options.failFirst.status).end();
    const file = byPath.get(path);
    if (!file) return void res.writeHead(404).end();
    serve(file, req, res, options);
  });
  const cdnPort = await listen(cdn, sockets);

  const origin = createServer((req, res) => {
    const url = req.url ?? '';
    if (!url.startsWith(PREFIX)) return void res.writeHead(404).end();
    const path = url.slice(PREFIX.length);
    seen('origin', decodeURIComponent(path), req);
    res.writeHead(302, { location: `http://127.0.0.1:${cdnPort}/cdn/${path}` }).end();
  });
  const originPort = await listen(origin, sockets);

  return {
    baseUrl: `http://127.0.0.1:${originPort}`,
    options,
    requests,
    close: async () => {
      for (const s of sockets) s.destroy();
      await Promise.all([close(origin), close(cdn)]);
    },
  };
}

function serve(file: ServedFile, req: IncomingMessage, res: ServerResponse, options: ServeOptions): void {
  if (options.junkBody !== undefined) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return void res.end(options.junkBody);
  }
  const body = options.corrupt?.has(file.path) ? flipped(file.body) : file.body;
  const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  const start = match && !options.ignoreRange ? Number(match[1]) : 0;
  if (start >= body.length && start > 0) {
    return void res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end();
  }
  const extra = Buffer.alloc(options.extraBytes ?? 0, 1);
  const payload = Buffer.concat([body.subarray(start), extra]);
  const headers: Record<string, string | number> = options.chunked ? {} : { 'content-length': payload.length };
  if (start > 0) {
    const shown = options.wrongRangeStart ? start + 1 : start;
    headers['content-range'] = `bytes ${shown}-${body.length - 1}/${body.length}`;
  }
  res.writeHead(start > 0 ? 206 : 200, headers);
  if (options.stallAfterBytes !== undefined) {
    res.write(payload.subarray(0, options.stallAfterBytes));
    return; // 黙る
  }
  res.end(payload);
}

function flipped(body: Buffer): Buffer {
  const copy = Buffer.from(body);
  copy[0] = (copy[0] ?? 0) ^ 0xff;
  return copy;
}

function listen(server: Server, sockets: Set<Socket>): Promise<number> {
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
