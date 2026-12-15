import { existsSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { delimiter, isAbsolute, join, normalize } from 'node:path';
import { MODEL_REVISION, MODEL_SUBDIR } from './modelManifest.js';

export interface Config {
  /**
   * 読み書きしてよいフォルダ。起動引数（.mcpb では user_config.allowed_dirs）と COHERE_SRT_ALLOWED_DIRS から。
   * COHERE_SRT_ALLOW_ALL が true なら / を加える（拡張の「どこのファイルでも扱う」）
   */
  readonly allowedDirs: readonly string[];
  /** ジョブの記録・ロック・サーバーの名簿を置くフォルダ */
  readonly homeDir: string;
  readonly cliPath: string;
  readonly modelDir: string;
  /** 名前だけなら、まだ見つかっていない（locateBinary で使うたびに探し直す） */
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
  /** ffmpeg・ffprobe を探すフォルダ（よくある置き場所と PATH） */
  readonly binDirs: readonly string[];
}

export interface ConfigOptions {
  readonly homedir?: string;
  readonly exists?: (path: string) => boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Claude Desktop はログインシェルの PATH を持たずに起動するので、よくある置き場所を先に探し、次に PATH を探す */
const BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] as const;

export function loadConfig(argv: readonly string[], env: Env, options: ConfigOptions = {}): Config {
  const home = options.homedir ?? osHomedir();
  const exists = options.exists ?? existsSync;
  const fromEnv = (env.COHERE_SRT_ALLOWED_DIRS ?? '').split(delimiter);
  const everywhere = env.COHERE_SRT_ALLOW_ALL === 'true' ? ['/'] : [];
  const allowedDirs = uniq([...argv, ...fromEnv, ...everywhere].map((d) => cleanDir(d, home)).filter(isPresent));
  const binDirs = uniq([...BIN_DIRS, ...(env.PATH ?? '').split(delimiter).filter((d) => isAbsolute(d))]);

  const homeDir = nonEmptyEnv(env.COHERE_SRT_HOME) ?? join(home, 'Library', 'Application Support', 'cohere-srt');

  return Object.freeze({
    allowedDirs: Object.freeze(allowedDirs),
    homeDir,
    cliPath: nonEmptyEnv(env.COHERE_SRT_CLI) ?? join(home, 'asr-bench', 'FluidAudio', '.build', 'release', 'fluidaudiocli'),
    modelDir: nonEmptyEnv(env.COHERE_SRT_MODEL_DIR) ?? managedModelDir(homeDir),
    ffmpegPath: locateBinary(nonEmptyEnv(env.COHERE_SRT_FFMPEG) ?? 'ffmpeg', binDirs, exists),
    ffprobePath: locateBinary(nonEmptyEnv(env.COHERE_SRT_FFPROBE) ?? 'ffprobe', binDirs, exists),
    binDirs: Object.freeze(binDirs),
  });
}

/**
 * 環境変数の値。空や、拡張の設定が空のときに置き換えられずに残った「${...}」は、指定なしとみなす
 */
export function nonEmptyEnv(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v === undefined || v === '' || v.startsWith('${') ? undefined : v;
}

/** 初回にダウンロードしたモデルを置くフォルダ。リビジョンごとに分ける（版を上げたら別のフォルダに取り直す） */
export function managedModelDir(homeDir: string): string {
  return join(homeDir, 'models', 'cohere-transcribe-2.0-coreml', MODEL_REVISION, MODEL_SUBDIR);
}

/** モデルのフォルダをこのサーバーが管理する（無ければダウンロードする）か。指定されたフォルダには手を出さない */
export function isModelDirManaged(env: Env): boolean {
  return nonEmptyEnv(env.COHERE_SRT_MODEL_DIR) === undefined;
}

function cleanDir(raw: string, home: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const expanded = trimmed === '~' || trimmed.startsWith('~/') ? join(home, trimmed.slice(1)) : trimmed;
  if (!isAbsolute(expanded)) return null;
  const normal = normalize(expanded);
  return normal.length > 1 && normal.endsWith('/') ? normal.slice(0, -1) : normal;
}

/**
 * プログラムの場所。パスならそのまま、名前だけならフォルダを順に探す。見つからなければ名前だけを返す
 * （使う前に ffmpeg_not_found として知らせる）。使うたびに呼べば、起動したあとに brew install しても見つかる
 */
export function locateBinary(
  configured: string, dirs: readonly string[], exists: (path: string) => boolean = existsSync,
): string {
  if (configured.includes('/')) return configured;
  return dirs.map((dir) => join(dir, configured)).find((p) => exists(p)) ?? configured;
}

function uniq<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function isPresent<T>(v: T | null): v is T {
  return v !== null;
}
