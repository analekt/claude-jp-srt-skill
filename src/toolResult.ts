import { describeError, isSrtError } from './errors.js';
import { log } from './log.js';

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  /**
   * 付けるときは content の JSON と同じ中身にする（クライアントによっては、こちらしか見せない）。
   * 本文をテキストで返す textResult は付けない
   */
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** ツールの中身を動かし、結果かエラーを MCP の形にする。想定外のエラーはログに残す */
export async function run(tool: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (isSrtError(e)) {
      return failure(e.code, e.message);
    }
    if (isAbort(e)) {
      // 呼び出し元が取り消したので、この結果は読まれない
      log.info(`${tool} の呼び出しが取り消されました`);
      return failure('cancelled', '呼び出しが取り消されました');
    }
    log.error(`${tool} で予期しないエラー`, e);
    return failure('internal_error', `サーバーの中でエラーが起きました: ${describeError(e)}`);
  }
}

/** AbortSignal で取り消されたときのエラー（DOMException の AbortError） */
function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

/** 値を JSON の文字列と structuredContent の両方で返す */
export function ok(value: object): ToolResult {
  const record = value as Record<string, unknown>;
  return { content: [{ type: 'text', text: JSON.stringify(record, null, 1) }], structuredContent: record };
}

/**
 * 長い本文はそのままの文字列で返し、structuredContent は付けない。
 * structuredContent があると、Claude Code はそちらしか見せないので、本文が Claude に届かない。
 * 次のページなどの要点は、本文の見出しの行に書く
 */
export function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

export function failure(code: string, message: string): ToolResult {
  const value = { error: code, message };
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], structuredContent: value, isError: true };
}
