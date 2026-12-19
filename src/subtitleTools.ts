import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Correction, ReviewItem } from './srt/corrections.js';
import { BACKCHANNEL_MODES } from './splitPlan.js';
import { DEFAULT_PUNCTUATION, PUNCTUATION_MODES } from './srt/punctuation.js';
import { SIDES } from './stereo/split.js';
import { TEXT_PAGE_MAX, TEXT_PAGE_SIZE, type SubtitleService, type TextPage } from './subtitleService.js';
import { ok, run, textResult } from './toolResult.js';

const GET_TEXT_DESCRIPTION = [
  '文字起こしの済んだ本文を、番号付きの文の表で返す（1行に「番号<TAB>開始<TAB>終了<TAB>本文」。時刻は 時:分:秒）。',
  '1行目は見出しで、全体の文の数と next_offset（次に渡す offset。最後のページでは null）を書く。',
  `offset は0から数える。既定で${TEXT_PAGE_SIZE}文ずつ返すので、next_offset が null になるまで offset を変えて呼び、全文を読む。`,
  '1字ごとの時刻は返さない（Mac の中に置いたまま、build_srt で使う）。',
  '話者ごとに分けたジョブ（split: "left_right"）では、1行が「番号<TAB>話者<TAB>開始<TAB>終了<TAB>本文<TAB>注」になる。'
    + '話者は L（左のマイクの人）か R（右のマイクの人）。左右の文を時刻の順に並べ、通しの番号を振る。'
    + '注は「かぶり?」（同じ言葉が相手の字幕にも出ているかもしれない）と「あいづち?」（1秒以下の短い発話。相づちか、相手の言葉の切れ端）で、無ければ空。'
    + '相手の声のかぶりと判定した言葉は表に出さない。見出しの行に、言葉の無かった側や、判定が不確かなことも書く。',
  'エラー: job_not_found、job_not_done（まだ文字起こし中か、失敗している）、'
    + 'not_two_speakers（話者ごとに分けたジョブで、左右の音量の差から2人を見分けられなかった。理由を伝え、split: "none" で1つのSRTを作るか聞く）。',
].join('\n');

const BUILD_DESCRIPTION = [
  '誤変換と脱字の修正を当てて字幕を組み、SRT（UTF-8）と修正一覧（Markdown）を元のファイルの隣に書く。',
  '修正は get_text の文番号（id）・修正前（before）・修正後（after）・理由（note）で渡す。修正前の文字列がその文にちょうど1か所あるときだけ置き換える。',
  '呼ぶたびに文字起こしの結果から当て直すので、毎回すべての修正を渡す。適用できなかった修正（corrections.rejected）は直して、全部の修正と一緒にもう一度呼ぶ。',
  '確信が持てない箇所は直さず review に入れる（修正一覧の「要確認」に載る）。',
  'SRT の句読点（「、」「。」）は、既定（punctuation: space）で半角スペースにし、行頭・行末では消す。残すのは punctuation: keep のときだけ。Cohere が打った句読点は corrections で直さない。文が言い切られているのに「。」が無く次の文につながっている箇所（文の途中）は、「。」を足す修正にしてよい（半角スペースを直接入れても消える）。',
  '書き出す名前は「元の名前.srt」と「元の名前_修正一覧.md」。同じ名前のファイルがこのサーバーの書いたものでなければ消さずに「元の名前_2.srt」などに書き、warnings で知らせる。',
  '返すもの: 字幕の枚数、点検の結果（先頭30件）、適用できなかった修正、Premiere に設定するフォントサイズの上限（FHD・4K・動画なら実際の横幅）。',
  '話者ごとに分けたジョブ（split: "left_right"）では、話者ごとに「元の名前_L.srt」「元の名前_L_修正一覧.md」「元の名前_R.srt」「元の名前_R_修正一覧.md」を書く'
    + '（左右のどれかの名前に人のファイルがあれば、全部を「元の名前_2_L.srt」などの同じ番号にする）。文の無い話者は書かず、skipped_speakers で知らせる。'
    + 'そのとき、その話者の同じ番号の前の字幕と修正一覧は、このサーバーが書いたまま変わっていなければ消す（直されていれば残し、warnings で知らせる）。'
    + '字幕を作らなかった話者の文への修正・要確認・消した文は、もう一方の話者の修正一覧に載せる。'
    + 'corrections と review は get_text の通しの番号で渡す。当てる順は corrections → drop → backchannels → speaker_overrides。'
    + 'drop は消す文の番号、speaker_overrides は話者を付け替える文（{id, speaker: "L"|"R"}）、'
    + 'backchannels: "drop" は「あいづち?」の文をまとめて消す（speaker_overrides に書いた文は消さない。同じ話者のまま書けば残せる）。'
    + '当てられない指定（無い番号、drop と speaker_overrides の両方にある番号）は止めずに edits.rejected で返す。迷う文は消さずに review に入れる。'
    + '1つのSRTにするジョブでは、この3つは使わない（warnings で知らせる）。',
  'エラー: job_not_found、job_not_done、not_two_speakers、path_not_allowed（元のフォルダが許可から外れた）、file_not_found（元のフォルダが無い）、permission_denied（元のフォルダに書き込めない。メッセージのとおり許可してから、同じ引数でもう一度呼ぶ）。',
].join('\n');

const CorrectionSchema = z.object({
  id: z.number().int().describe('文の番号（get_text の1列目）'),
  before: z.string().describe('修正前の文字列。その文にちょうど1か所あること'),
  after: z.string().default('').describe('修正後の文字列（消すなら空）'),
  note: z.string().nullish().describe('理由（修正一覧に載る）'),
});

const OverrideSchema = z.object({
  id: z.number().int().describe('文の番号（get_text の1列目）'),
  speaker: z.enum(SIDES).describe('付け替える先の話者（L＝左のマイクの人、R＝右のマイクの人）'),
});

const ReviewSchema = z.object({
  id: z.number().int().describe('文の番号'),
  text: z.string().describe('確かめてほしい箇所（その文の中の文字列）'),
  note: z.string().nullish().describe('気になる点（修正一覧に載る）'),
});

/** note の null は「理由なし」として扱う */
function withNote<T extends { note?: string | null }>(item: T): Omit<T, 'note'> & { note?: string } {
  const { note, ...rest } = item;
  return note === null || note === undefined ? rest : { ...rest, note };
}

/**
 * 1行目は見出し（範囲・全体の文の数・next_offset）。2行目からが文の表。
 * 話者ごとに分けたジョブでは、表の列に話者と注が加わり、見出しの最後に伝えることを添える
 * （文が1つも無いページでも添える。文が1つも無いジョブでは、offset のせいにしない）
 */
export function pageText(p: TextPage): string {
  const notes = p.split ? `。${p.split.notes.join('')}` : '';
  if (p.count === 0) {
    const why = p.split && p.total_sentences === 0 ? '' : `。offset=${p.offset} は文の数を超えています`;
    return `文はありません（全${p.total_sentences}文${why}）。next_offset=null${notes}\n`;
  }
  const columns = p.split ? '番号<TAB>話者<TAB>開始<TAB>終了<TAB>本文<TAB>注' : '番号<TAB>開始<TAB>終了<TAB>本文';
  const range = `文 ${p.offset + 1}〜${p.offset + p.count} / 全${p.total_sentences}文（${columns}）。`;
  const next = p.next_offset === null
    ? 'next_offset=null（これで全部です）'
    : `next_offset=${p.next_offset}（続きは offset=${p.next_offset} で get_text を呼ぶ）`;
  return `${range}${next}${notes}\n${p.text}`;
}

export function registerSubtitleTools(server: McpServer, subtitles: SubtitleService): void {
  server.registerTool(
    'get_text',
    {
      title: '番号付きの本文を読む',
      description: GET_TEXT_DESCRIPTION,
      inputSchema: z.object({
        job_id: z.string().min(1).describe('transcribe_start が返した job_id'),
        offset: z.number().int().min(0).optional().describe('何文目から返すか（0から数える）。既定0'),
        limit: z.number().int().min(1).max(TEXT_PAGE_MAX).optional().describe(`返す文の数。既定${TEXT_PAGE_SIZE}、最大${TEXT_PAGE_MAX}`),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ job_id, offset, limit }) =>
      run('get_text', async () => textResult(pageText(await subtitles.getText(job_id, offset, limit)))),
  );

  server.registerTool(
    'build_srt',
    {
      title: '字幕を組んで書き出す',
      description: BUILD_DESCRIPTION,
      inputSchema: z.object({
        job_id: z.string().min(1).describe('transcribe_start が返した job_id'),
        lines: z.union([z.literal(1), z.literal(2)]).describe('1枚の行数（1行か最大2行）'),
        chars_per_line: z.number().min(1).describe('1行の最大字数（全角1字、半角0.5字）。標準20・大きめ16・小さめ24・特大13'),
        corrections: z.array(CorrectionSchema).default([]).describe('誤変換・脱字の修正'),
        review: z.array(ReviewSchema).default([]).describe('直さずに確かめてほしい箇所'),
        punctuation: z.enum(PUNCTUATION_MODES).default(DEFAULT_PUNCTUATION)
          .describe('句読点の扱い。space（既定）は「、」「。」を半角スペースにし、行頭・行末では消す。keep は残す'),
        drop: z.array(z.number().int()).default([]).describe('話者ごとに分けたジョブだけ：消す文の番号'),
        speaker_overrides: z.array(OverrideSchema).default([]).describe('話者ごとに分けたジョブだけ：話者を付け替える文'),
        backchannels: z.enum(BACKCHANNEL_MODES).default('keep')
          .describe('話者ごとに分けたジョブだけ：keep（既定）は「あいづち?」の文を残す。drop はまとめて消す（speaker_overrides に書いた文は残す）'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ job_id, lines, chars_per_line, corrections, review, punctuation, drop, speaker_overrides, backchannels }, ctx) =>
      run('build_srt', async () => ok(await subtitles.buildSrt({
        jobId: job_id,
        lines,
        charsPerLine: chars_per_line,
        corrections: corrections.map((c): Correction => withNote(c)),
        review: review.map((r): ReviewItem => withNote(r)),
        punctuation,
        drop,
        speakerOverrides: speaker_overrides,
        backchannels,
      }, ctx.mcpReq.signal))),
  );
}
