/**
 * サーバーのログ。stdout は MCP の通信に使うので、ログは必ず stderr に書く。
 */
type Level = 'info' | 'warn' | 'error';

function write(level: Level, message: string, detail?: unknown): void {
  const time = new Date().toISOString();
  const extra = detail === undefined ? '' : ` ${formatDetail(detail)}`;
  process.stderr.write(`[${time}] [cohere-srt] [${level}] ${message}${extra}\n`);
}

function formatDetail(detail: unknown): string {
  if (detail instanceof Error) return detail.stack ?? detail.message;
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

export const log = {
  info: (message: string, detail?: unknown) => write('info', message, detail),
  warn: (message: string, detail?: unknown) => write('warn', message, detail),
  error: (message: string, detail?: unknown) => write('error', message, detail),
} as const;
