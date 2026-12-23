import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { TranscribeService } from './service.js';
import { SPLIT_MODES } from './stereo/split.js';
import { registerSubtitleTools } from './subtitleTools.js';
import type { SubtitleService } from './subtitleService.js';
import { ok, run } from './toolResult.js';

const START_DESCRIPTION = [
  'Premiere Pro から書き出した音声（mp3・m4a・wav）か横動画（mp4）の文字起こしを、Mac の上で始める。',
  '確かめて受け付けるだけですぐ返り、文字起こしは裏で進む（55分の収録で5分ほど）。',
  '返った job_id を transcribe_status に渡して、終わるまで待つ。待つあいだに、字幕の行数と1行の字数をユーザーに聞くとよい。',
  '同じ中身のファイルの結果が残っていれば、やり直さずにそれを使う（state が done で返る）。ただし split を省いて2人の収録を渡したときは、先に needs_split_choice が返る。',
  '初めて使うときは、文字起こしのモデル（約4.3GB）をダウンロードしてから始める。そのときも受け付けてすぐ返り、model_download_required が true になる。transcribe_status を呼び続けて待つ。',
  '左右に1人ずつ2人の声を振ったステレオの収録なら、話者ごとに2つのSRTに分けられる（左右を別々に文字起こしするので、時間は約2倍）。'
    + 'split を省いてそうした収録だと判定したときは、文字起こしを始めずに state が needs_split_choice で返る（job_id は無い）。'
    + 'ユーザーに話者ごとに分けるか聞き、split を "left_right"（分ける）か "none"（分けない）にして呼び直す。'
    + 'ユーザーが一度選んだら、同じファイルで呼び直すときも同じ split を付ける（省くと、また聞く返事になる）。'
    + 'ユーザーが初めから左右（話者ごと）に分けるよう頼んだときは、split: "left_right" で呼ぶ。'
    + '返事の stereo.warning が null でなければ、うまく分けられないかもしれないことをユーザーに伝える。',
  'エラー: path_not_allowed（許可したフォルダの外）、file_not_found、unsupported_format、vertical_video（縦動画は未対応）、'
    + 'not_stereo・not_two_speakers（split: "left_right" なのに、ステレオでないか、左右に1人ずつではない。理由をユーザーに伝え、いつもどおり1つのSRTを作るか聞く。作るなら split: "none" で呼び直す）、'
    + 'model_not_ready（文字起こしのプログラムが無いか、指定したモデルのフォルダにモデルがそろっていない。メッセージに直し方がある）、'
    + 'not_enough_space（モデルを置く空き容量が足りない。空きを作ってからもう一度呼ぶ）、ffmpeg_not_found（ffmpeg が無い。brew install ffmpeg で入れてから、もう一度呼ぶ。起動し直さなくてよい）、'
    + 'permission_denied（macOS がファイルを読むのを止めた。メッセージのとおりシステム設定で許可してから、もう一度呼ぶ）、'
    + 'unsupported_mac（Apple Siliconで macOS 14 以降の Mac でない。この Mac では使えないので、もう一度呼ばない）。',
].join('\n');

const STATUS_DESCRIPTION = [
  'transcribe_start で受け付けた文字起こしの状態を返す。',
  '完了（done）か失敗（failed）になるか、wait_seconds 秒（既定45、最大50）がたつまで待ってから返る。返事を書く時間を残すため、待つのは48秒までで、呼び出しは50秒以内に返る。',
  'state が queued か running なら、もう一度呼ぶ。done になったら get_text で本文を読む。進み具合（progress_percent・remaining_sec）は経過時間からの見積もり。',
  'model_download が null でなければ、初回のモデルのダウンロード中で、state は queued のまま。もう一度呼ぶ。ダウンロードの進み具合は model_download に入る（progress_percent・remaining_sec は文字起こしの値）。',
  'ダウンロードに失敗すると failed になり、error.code が model_download_failed、error.retryable が true（回線や配布元の不調・壊れたファイル。transcribe_start を呼び直せば続きから）か false（空き容量・書き込めないフォルダー・配布元の拒否。直すか時間をおくまで、すぐ呼び直しても無駄）になる。',
  '失敗したときは error に理由とログの末尾が入る。もう一度 transcribe_start を呼ぶとやり直す。',
  'エラー: job_not_found（受付番号が見つからない。transcribe_start からやり直す）。',
].join('\n');

export function registerTools(server: McpServer, service: TranscribeService, subtitles: SubtitleService): void {
  registerTranscribeTools(server, service);
  registerSubtitleTools(server, subtitles);
}

function registerTranscribeTools(server: McpServer, service: TranscribeService): void {
  server.registerTool(
    'transcribe_start',
    {
      title: '文字起こしを始める',
      description: START_DESCRIPTION,
      inputSchema: z.object({
        path: z.string().min(1).describe('音声か動画の絶対パス（mp3・mp4・m4a・wav）'),
        // 既定値は付けない（省いたときだけ、左右を調べて分けるかを聞く）
        split: z.enum(SPLIT_MODES).optional().describe(
          '話者ごとに分けるか。left_right＝左右に1人ずつ振った2人の収録を、左と右で別々に文字起こしする（時間は約2倍）。'
            + 'none＝分けない（1つのSRT）。省くと、左右に1人ずつの2人の収録と判定したときだけ、始めずに needs_split_choice で返る',
        ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path, split }, ctx) => run('transcribe_start', async () => ok(await service.start(path, split, ctx.mcpReq.signal))),
  );

  server.registerTool(
    'transcribe_status',
    {
      title: '文字起こしの状態を見る',
      description: STATUS_DESCRIPTION,
      inputSchema: z.object({
        job_id: z.string().min(1).describe('transcribe_start が返した job_id'),
        wait_seconds: z.number().min(0).optional().describe('終わるまで待つ最大の秒数。既定45、最大50（それより大きい値は50になる）。実際に待つのは48秒まで'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ job_id, wait_seconds }, ctx) =>
      run('transcribe_status', async () => ok(await service.status(job_id, wait_seconds, ctx.mcpReq.signal))),
  );
}
