/** 拡張（.mcpb）として動いているときは、マニフェストがこの環境変数を渡す */
export const LAUNCHER_ENV = 'COHERE_SRT_LAUNCHER';

/** 配布する拡張の名前（mcpb/manifest.json の name）。Claude の設定画面にはこの名前で出る */
export const EXTENSION_NAME = 'jp-srt';

/** Claude Desktop の拡張として動いているか（直し方の案内を、拡張の設定画面の言葉で書くため） */
export function isExtension(): boolean {
  return process.env[LAUNCHER_ENV] === 'mcpb';
}
