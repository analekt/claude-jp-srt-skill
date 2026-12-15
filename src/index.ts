#!/usr/bin/env node
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { isModelDirManaged, loadConfig, nonEmptyEnv } from './config.js';
import { clearOwnLeftovers } from './jobs/lock.js';
import { killAllChildren } from './jobs/runCommand.js';
import { JobRunner } from './jobs/runner.js';
import { ServerRegistry } from './jobs/servers.js';
import { JobStore } from './jobs/store.js';
import { log } from './log.js';
import { MODEL_DOWNLOAD_LOCK, ModelDownloader } from './modelDownload.js';
import { createServer, SERVER_VERSION } from './server.js';
import { TranscribeService } from './service.js';
import { SubtitleService } from './subtitleService.js';
import { macProblem, systemFacts } from './macSupport.js';

const TRANSCRIBE_LOCK = 'transcribe.lock';
/** 終わるときの片付けにかける時間の上限（子を止めるのに3秒かかることがある） */
const STOP_LIMIT_MS = 8_000;

/**
 * 起動: node dist/index.js [許可するフォルダ ...]
 * .mcpb では user_config.allowed_dirs（複数選択）が、フォルダ1つにつき1つの引数として渡る。
 * stdout は MCP の通信専用。ログは stderr に出す。
 */
async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2), process.env);
  await mkdir(config.homeDir, { recursive: true });
  const registry = new ServerRegistry(join(config.homeDir, 'servers'));
  await registry.register(process.pid);
  // 同じ番号だった前のプロセスが残したロックは、ほかのサーバーから「生きている持ち主」に見えるので先に消す
  await clearOwnLeftovers(
    [join(config.homeDir, TRANSCRIBE_LOCK), join(config.homeDir, MODEL_DOWNLOAD_LOCK)], process.pid,
  ).catch((e) => log.warn('前のプロセスが残したロックを片付けられませんでした', e));
  await registry.prune().catch((e) => log.warn('終わったサーバーの名簿を片付けられませんでした', e));
  const isAlive = (pid: number) => registry.isAlive(pid);
  const store = new JobStore(join(config.homeDir, 'jobs'));
  // モデルのフォルダを指定されていなければ、初回にダウンロードする（起動しただけでは取りにいかない）
  const model = isModelDirManaged(process.env)
    ? new ModelDownloader({
      modelDir: config.modelDir, homeDir: config.homeDir, pid: process.pid, isAlive,
      // 試験用（scripts/e2e-download.mjs）。中身はハッシュで確かめるので、配り元を変えても安全
      baseUrl: nonEmptyEnv(process.env.COHERE_SRT_MODEL_BASE_URL),
    })
    : undefined;
  const runner = new JobRunner({
    store, config, pid: process.pid, lockFile: join(config.homeDir, TRANSCRIBE_LOCK), isAlive, model,
  });
  const service = new TranscribeService({ config, store, runner, pid: process.pid, isAlive, model });

  log.info(`cohere-srt ${SERVER_VERSION} を起動します`, {
    allowedDirs: config.allowedDirs, homeDir: config.homeDir, cli: config.cliPath, model: config.modelDir,
    modelManaged: model !== undefined, modelReady: model === undefined ? null : await model.isReady(),
    ffmpeg: config.ffmpegPath, ffprobe: config.ffprobePath,
  });
  const macProblemNow = await macProblem(systemFacts());
  if (macProblemNow !== null) log.warn(macProblemNow);
  if (config.allowedDirs.length === 0) {
    log.warn('許可したフォルダがありません。どのファイルも path_not_allowed になります');
  }

  const subtitles = new SubtitleService({ config, store });

  const handle = serveStdio(() => createServer(service, subtitles), {
    onerror: (e) => log.error('MCP の通信でエラー', e),
  });

  let stopping = false;
  const stop = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`終了します（${reason}）`);
    // 片付けが固まっても、必ず終わる（残った子は exit のときに止める）
    setTimeout(() => process.exit(0), STOP_LIMIT_MS).unref();
    await runner.shutdown().catch((e) => log.error('ジョブを止めるときにエラー', e));
    await registry.unregister(process.pid).catch((e) => log.error('名簿から外すときにエラー', e));
    await handle.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
  process.stdin.on('close', () => void stop('stdin closed'));
  process.stdout.on('error', () => void stop('stdout closed'));

  try {
    await service.recover();
  } catch (e) {
    // 引き継ぎに失敗しても、新しい受付はできるので動き続ける
    log.error('途中で止まっていたジョブを引き継げませんでした', e);
  }
}

// どんな終わり方でも、動いている ffmpeg・fluidaudiocli を残さない
process.on('exit', killAllChildren);
process.on('unhandledRejection', (e) => log.error('処理されなかったエラー', e));
// クライアントが先に消えると、ログの書き込みが EPIPE になる。ログの行き先はもう無いので捨て、
// その例外で片付け（ジョブを待機に戻す・名簿とロックを消す）が途中で止まらないようにする
process.stderr.on('error', () => undefined);

main().catch((e) => {
  log.error('起動に失敗しました', e);
  process.exit(1);
});
