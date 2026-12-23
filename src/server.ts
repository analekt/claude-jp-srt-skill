import { McpServer } from '@modelcontextprotocol/server';
import type { TranscribeService } from './service.js';
import type { SubtitleService } from './subtitleService.js';
import { registerTools } from './tools.js';

export const SERVER_NAME = 'cohere-srt';
export const SERVER_VERSION = '0.2.0';

export function createServer(service: TranscribeService, subtitles: SubtitleService): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Mac の上で Cohere Transcribe 2 を動かし、日本語の横動画用SRT字幕を作るためのサーバー。'
        + '手順: transcribe_start で文字起こしを始め、transcribe_status で終わるまで待つ（待つあいだに行数と1行の字数をユーザーに聞く）。'
        + '終わったら get_text で全文を読み、誤変換・脱字と、抜けた句点（「。」）の修正を作って build_srt に渡す。'
        + '左右に1人ずつ2人の声が入った収録では、transcribe_start が文字起こしを始めずに needs_split_choice を返すことがある。'
        + 'そのときは行数・字数と一緒に、話者ごとに2つのSRTに分けるか（分けるならあいづちを字幕に入れるか）を聞き、split を付けて呼び直す。',
    },
  );
  registerTools(server, service, subtitles);
  return server;
}
