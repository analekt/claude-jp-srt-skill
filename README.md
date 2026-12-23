# jp-srt（claude-jp-srt-skill）

Premiere Proなどから書き出した音声・動画から、Apple Silicon搭載のMacで日本語のSRT字幕を作る、Claude用のスキルとローカルMCPサーバーです。

- **文字起こしはMacの中で完結します。映像データも音声データも外部に送信されません。**文字起こししたものはClaudeに送信されます。
- 字幕は文節で改行し、1行の字数・行数・表示時間がなるべく揃うよう設計しています。
- Claudeはユーザーに対して字幕の行数と文字数を聞き、文字起こしの誤変換と脱字を直し、抜けた句点を補った上でSRTファイルを出力し、結果を報告します。

> AnthropicとCohereの公式のものではありません。個人が作ったものです。文字起こしには、Cohere Transcribe 2（Apache-2.0）のCore ML版を[FluidAudio](https://github.com/FluidInference/FluidAudio)で動かしています。「Claude」はAnthropic、「Cohere」はCohereの商標です。

## 使い方（Claude Desktop）

### 必要なもの

- Apple Silicon（M1以降）のMacで、macOS 14（Sonoma）以降。Intelのプロセッサや、それより前のmacOSやWindowsでは動きません（対応していないMacで文字起こしを頼むと、モデルをダウンロードする前に断ります）。
- MacのClaude Desktopアプリ。ブラウザから利用するclaude.aiや、スマートフォンのアプリからは使えません。
- ffmpeg（Homebrewで入れます。[Homebrewのffmpeg](https://formulae.brew.sh/formula/ffmpeg)・[ffmpegの公式のダウンロードページ](https://ffmpeg.org/download.html)）
- 空き容量が約5GB（初回に文字起こしのモデル（約4.3GB）をダウンロードします）
- Team・Enterpriseのプランでは、拡張・スキル・コード実行を管理者が許可していることが必要です。

### 入れ方

1. [Releases](https://github.com/analekt/claude-jp-srt-skill/releases/latest)から、`jp-srt-<版>.mcpb`（拡張）と`jp-srt-skill.zip`（スキル）をダウンロードします。
2. ターミナルでffmpegを入れます。Homebrewがなければ、先に https://brew.sh から入れます。

   ```sh
   brew install ffmpeg
   ```

   ffmpegは、[公式のダウンロードページ](https://ffmpeg.org/download.html)からも入手できますが、jp-srtでは、Homebrewで入れる方法を勧めます（[Homebrewのffmpegのページ](https://formulae.brew.sh/formula/ffmpeg)）。ダウンロードしたものを使うときは、`ffmpeg`と`ffprobe`の両方を`/usr/local/bin`に置きます。署名のないプログラムは、macOSに止められることがあります。

3. Claude Desktopの設定の「拡張機能」に、`jp-srt-<版>.mcpb`をドラッグして入れます。設定の画面は、そのままでかまいません（「どこのファイルでも扱う」がオンになっています）。
4. 設定の「機能」で、コード実行とファイル作成をオンにします。
5. サイドバーの「プラグイン」→「プラグインをアップロード」で`jp-srt-skill.zip`を選び、「アップロード」を押します。一覧に出たjp-srtをオンにします。ブラウザーでは claude.ai/customize/skills から入れられます。

拡張はMacごとに入れます。スキルはアカウントに入るので、1回アップロードすれば、同じアカウントのどのMacでも使えます。

### 字幕を作る

1. 新しいチャットで`/jp-srt`と打ち、音声か動画のファイルの絶対パスを貼ります（動画や音声ファイルを送る必要はありません）。パスは、Finderでファイルを選んでOption＋Command＋Cを押すとコピーできます。ファイルをチャットにドラッグすると、アップロードになり、jp-srtスキルに届きません。
2. デスクトップ・書類・ダウンロード・外付けのドライブのファイルを初めて使うときに、macOSが確認を出す場合があるので、自身の判断で「許可」を押してください。
3. jp-srtのツールを使う許可を求められたら許可してください。毎回の確認は、Claude Desktopの設定の「拡張機能」→ jp-srtの「ツールの権限」で変えられます。
4. 初回に実行するときにのみ、カナダのCohere社が開発した文字起こし専用のAIモデル「Cohere Transcribe 2」（約4.3GB）をHugging Faceからダウンロードします。ダウンロードのあとの最初の文字起こしは、モデルの読み込みに1分ほど余計にかかります。文字起こしにかかる時間はMacの能力次第ですが、1時間の収録で6分ほどです。
5. 待っているあいだに、何行の、何文字の字幕を作りたいかを聞かれます。自然言語でおおまかに「大きめ」「小さめ」と指定することも可能です。
6. 最初に指定した映像データまたは音声データと同じフォルダに、`元の名前.srt`と`元の名前_修正一覧.md`ができます。同じ名前のファイルがすでにあれば、消さずに`元の名前_2.srt`などに書きます。SRTをPremiere Proに読み込み、返事に書かれたフォントサイズの上限を目安に設定します。

扱える形式は、mp3・m4a・wav・mp4（横動画）です。縦動画にはまだ対応していません。希望があれば対応しようと思っています。

### 2人の収録を話者ごとに分ける

対談などで、2人の声をステレオの左と右に1人ずつ振って書き出した音声なら、話者ごとに2つのSRTを作れます。Premiereで、話者ごとのキャプショントラックに分けて使う想定です。

- 頼まなくても、左右に1人ずつの収録だとわかると、文字起こしを始める前に「話者ごとに分けますか」と聞かれます。初めから「話者ごとに字幕を分けて」「話者分離して」と頼んでもかまいません。
- 分けるときは、あいづち（「うん」「なるほど」など）を字幕に入れるかも聞かれます。
- 左右を別々に文字起こしするので、時間は約2倍かかります（1時間の収録で15分ほど）。
- 元のファイルと同じフォルダーに、`元の名前_L.srt`（左の人）と`元の名前_R.srt`（右の人）、それぞれの修正一覧ができます。
- マイクには相手の声も小さく入ります（かぶり）。左右の音量の差から、相手の声のかぶりと判定した言葉は、その人の字幕から除きます。2人が同時に話した所は、両方の字幕に残ります。
- 同じ言葉の繰り返しや、相づちが文の終わりに重なった所では、言葉が抜けたり、相手の字幕に入ったりすることがあります。
- 左右が同じ音（モノラルを左右に入れたもの）や、片側に声の入っていない音声は、話者ごとには分けられません。そのときは理由を伝えたうえで、いつもどおり1つのSRTを作るか聞かれます。

### 困ったとき

| 言われたこと | 直し方 |
| --- | --- |
| ffmpegが見つからない（`ffmpeg_not_found`） | ターミナルで`brew install ffmpeg`を実行します。入れたら、アプリを開き直さずにそのまま続けられます |
| macOSがファイルを読むのを許していない（`permission_denied`） | システム設定の「プライバシーとセキュリティ」→「ファイルとフォルダ」で、Claudeの、ファイルのある場所（「デスクトップ」など）をオンにします。反映されなければ、Claude Desktopを開き直します |
| このMacでは文字起こしができない（`unsupported_mac`） | Apple SiliconでmacOS 14以降のMacが必要です |
| 空き容量が足りない（`not_enough_space`） | 約5GB空けてから、もう一度頼みます |
| モデルのダウンロードが止まった | 回線を確かめて、もう一度頼みます。ダウンロードした分は残り、続きから取ります |
| jp-srtのツールが見つからない | 設定の「拡張機能」でjp-srtがオンになっているかを確かめ、新しいチャットを開きます |
| 話者ごとに分けられない（`not_stereo`・`not_two_speakers`） | 左右に1人ずつの収録になっていません。Premiereで、話者ごとのトラックを左と右に振って書き出し直すか、1つのSRTにします |

### 消すとき

- 拡張：設定の「拡張機能」でjp-srtを削除します。
- スキル：サイドバーの「プラグイン」でjp-srtを削除します。
- 文字起こし専用AIモデルとそれまで実行した記録：`~/Library/Application Support/cohere-srt`にあります（モデルは`models/`の中、約4.3GB）。フォルダーごと消してかまいません。次に使うときは、またダウンロードします。

## 開発者向け

ここから下は、ソースから動かす人と、開発する人向けです。

サーバーの中の名前（環境変数の`COHERE_SRT_*`、`~/Library/Application Support/cohere-srt`、Claude Codeへの登録名の例）は、開発の初めの名前cohere-srt（使っている文字起こしのモデルから取った）のままです。ジョブの記録とモデルの置き場所を、配った拡張と共有するためです。

### いまの状態

0.1.0が最初の公開版です。2026-12-16に、別のMac（Apple Silicon）で、拡張を入れるところからPremiere Proで字幕を見るところまで確かめました。

0.2.0で、左右に1人ずつ2人の声を振った収録を、話者ごとに2つのSRTに分けられるようにしました。2026-12-23に、55分の対談で、拡張から2つのSRTを作り、Premiere Proで2つのキャプショントラックとして同時に表示できるところまで確かめました。

| 段階 | 中身 | 状態 |
| --- | --- | --- |
| 1 | `transcribe_start`・`transcribe_status`（文字起こしを裏で進め、50秒以内に返る） | できた |
| 2 | 字幕の組み立てと点検（`src/srt/`） | できた |
| 3 | `get_text`・`build_srt`のツールと、`/srt`スキル（`skills/srt/`） | できた |
| 4 | デスクトップ拡張（.mcpb、配布名 jp-srt）、モデルの初回ダウンロード、チャット向けのスキル | できた。別のMacで確かめた |
| 5 | 話者ごとに分ける（`split: "left_right"`、0.2.0） | できた |

### ソースから動かすのに必要なもの

- Apple SiliconのMac、macOS 14以降
- Node.js 22以上（文節の区切りに使う`budoux` 0.10.5が22以上を求めるため）
- ffmpegとffprobe（Homebrewの`brew install ffmpeg`など）
- `fluidaudiocli`：FluidAudioを`swift build -c release`でビルドしたもの
- モデル：Hugging Faceの`FluidInference/cohere-transcribe-2.0-coreml`の`f16`から要る17ファイル（約4.3GB、リビジョンを固定）。`COHERE_SRT_MODEL_DIR`を指定しなければ、初回に自動でダウンロードする（下の「モデルの初回ダウンロード」）

### Claude Codeで使う（ソースから）

```sh
npm ci
npm run build
```

起動するときの引数に、読み書きしてよいフォルダーを渡します。許可したフォルダーの外のファイルは扱いません。どこのファイルでも扱うなら`/`を渡します。

```sh
node dist/index.js ~/Movies ~/Desktop
```

Claude Codeに登録する例：

```sh
claude mcp add -s user cohere-srt \
  -e COHERE_SRT_CLI=/path/to/FluidAudio/.build/release/fluidaudiocli \
  -- node /path/to/claude-jp-srt-skill/dist/index.js ~/Movies "/Volumes/My SSD"
```

モデルがすでに手元にあるなら、`-e COHERE_SRT_MODEL_DIR=/path/to/cohere-transcribe-2.0-coreml/f16`を足します。足さなければ、初回にダウンロードします。

- `-s user`を付けると、どのフォルダーで開いたセッションからも使えます。付けないと既定の`local`になり、登録したときのフォルダーで開いたセッションでしか使えません。
- 空白を含むパスは引用符で囲みます。
- 許可するフォルダーを変えるときは、`claude mcp remove cohere-srt -s user`で外してから登録し直し、Claude Codeを開き直します。
- 許可の外のファイルを渡すと`path_not_allowed`になり、メッセージに加えるフォルダーと、いま許可しているフォルダーが書かれます。
- Claude Code用のスキルは、`skills/srt/`を`~/.claude/skills/srt/`に置きます（下の「/srtスキル」）。

### 環境変数

| 変数 | 中身 | 既定値 |
| --- | --- | --- |
| `COHERE_SRT_ALLOWED_DIRS` | 許可するフォルダー（`:`で区切る）。起動引数に足される | なし |
| `COHERE_SRT_ALLOW_ALL` | `true`なら`/`を許可に足す（どこのファイルでも扱う） | なし |
| `COHERE_SRT_LAUNCHER` | `mcpb`なら、エラーの直し方（`path_not_allowed`・`ffmpeg_not_found`・`model_not_ready`・`permission_denied`）を拡張の言葉で書く。拡張の設定画面を案内し、環境変数は案内しない（拡張のマニフェストが渡す） | なし |
| `COHERE_SRT_HOME` | ジョブの記録と結果を置くフォルダー | `~/Library/Application Support/cohere-srt` |
| `COHERE_SRT_CLI` | `fluidaudiocli`のパス | `~/asr-bench/FluidAudio/.build/release/fluidaudiocli`（作者の開発機の置き場所） |
| `COHERE_SRT_MODEL_DIR` | モデルのフォルダー。指定すると、そこにそろっていることを求め、ダウンロードはしない | `COHERE_SRT_HOME`の`models/cohere-transcribe-2.0-coreml/<リビジョン>/f16`（初回に自動でダウンロード） |
| `COHERE_SRT_FFMPEG` | ffmpegのパス | `/opt/homebrew/bin`・`/usr/local/bin`・`/usr/bin`・`PATH`の順に探す |
| `COHERE_SRT_FFPROBE` | ffprobeのパス | 同上 |
| `COHERE_SRT_MODEL_BASE_URL` | モデルの配り元（試験用。中身はハッシュで確かめる） | `https://huggingface.co` |

ffmpegとffprobeが起動したときに見つからなければ、`transcribe_start`のたびに探し直します。あとから`brew install ffmpeg`で入れても、起動し直さずに使えます。

`COHERE_SRT_CLI`の既定値は、作者の開発機の置き場所です。ほかの環境では、ビルドした`fluidaudiocli`のパスを指定してください（拡張では同梱のものを使います）。

### モデルの初回ダウンロード

`COHERE_SRT_MODEL_DIR`を指定しなければ、最初の`transcribe_start`のときに、モデルをHugging Faceからダウンロードします。

- 要る17ファイル（4,341,786,917バイト）だけを、固定したリビジョン（`src/modelManifest.ts`）から、小さい順に取ります。1ファイルずつ`.part`に書き、大きさとハッシュ（LFSのファイルはsha256、ほかはgitのblobのsha1）を確かめてから正式な名前にします。
- `transcribe_start`は、ダウンロードがあっても受け付けてすぐ返ります（`model_download_required`が`true`）。進み具合は`transcribe_status`の`model_download`に出ます。ジョブは、モデルがそろうまで`queued`のまま待ちます。
- 途切れたら、続きから（HTTPのRange）つなぎ直します。待つ時間は2秒から30秒まで伸ばし、少しでも進めば2秒に戻します。`.part`が伸びない試みが8回続き、しかも10分たったら諦めて、ジョブを失敗にします。ダウンロードした分は残るので、`transcribe_start`をもう一度呼ぶと続きから再開します。サーバーが止まっても、次に起動したサーバーが続きから取ります。
- 確かめたファイルは、ディスクに書き切ってから正式な名前にします（あとは大きさしか見ないため）。同じファイルが2回壊れていたとき（途中で回線が切れても数え直さない）と、1ファイルで大きさの3倍（少なくとも64MiB）を受け取ったときも諦めます。続きを頼んだのに全体が送られてきたら、手元にある分を読み飛ばして続きだけを書き足します（大きさの分からない応答では、手元の分を捨てません）。
- 失敗したジョブの`error.code`は`model_download_failed`です。`error.retryable`が`true`（回線や配り元の不調・届くデータが合わない・壊れたファイル）なら、`transcribe_start`を呼び直せば続きから取ります。`false`（空き容量・書き込めないフォルダー・配り元の拒否）なら、それを直すまで呼び直しても同じです。
- 同じMacで2つのサーバー（Claude DesktopとClaude Code）が動いていても、取るのは1つだけです（`model-download.lock`）。もう1つはディスクの上の大きさで進み具合を見ながら待ちます。ダウンロードは、文字起こしのロックの外で待つので、ほかの文字起こしを止めません。
- 空き容量が足りなければ、ジョブを作る前に`not_enough_space`を返します。同じ中身のファイルの結果が残っていれば、空き容量は確かめずにその結果を返します。
- 起動したときに、自分と同じプロセス番号が書いてある残りのロック（前のプロセスの残り）を消します。番号が使い回されると、ほかのサーバーがそのロックを生きているとみなして、待ち続けるためです。
- Nodeの`fetch`はプロキシ（`HTTPS_PROXY`）を使いません。プロキシの内側では取れないので、モデルを手で置いて`COHERE_SRT_MODEL_DIR`を指定します。

## ツール

| ツール | 中身 |
| --- | --- |
| `transcribe_start` | `path`（mp3・m4a・wav・横動画のmp4の絶対パス）を受け付けて、すぐ返る。文字起こしは裏で進む。同じ中身のファイルの結果が残っていれば、それを使う。`split`（`left_right`か`none`）で話者ごとに分けるかを決める。省いて、左右に1人ずつの2人の収録と判定したときは、文字起こしを始めずに`state: "needs_split_choice"`で返す（ジョブは作らない） |
| `transcribe_status` | `job_id`の状態を返す。終わるか、`wait_seconds`（既定45、最大50）がたつまで待つ。呼び出しは50秒以内に返る |
| `get_text` | 番号付きの文（番号・開始・終了・本文）を`offset`（0から）から`limit`（既定150）文ずつ、テキストだけで返す。1行目の見出しに全体の文の数と`next_offset`を書く。1字ごとの時刻は返さない。話者ごとに分けたジョブでは、番号・話者（`L`・`R`）・開始・終了・本文・注（「かぶり?」「あいづち?」）の6列にする |
| `build_srt` | `lines`（1か2）・`chars_per_line`・`corrections`・`review`・`punctuation`を受け取り、修正を当てて字幕を組み、SRTと修正一覧を元のファイルの隣に書く。`punctuation`は既定で`space`。SRTの「、」「。」を半角スペースにし、行頭・行末では消す。`keep`なら残す。話者ごとに分けたジョブでは、`drop`（消す文）・`speaker_overrides`（話者を付け替える文）・`backchannels`（`keep`か`drop`。「あいづち?」の文をまとめて消すか。あいづちでない短い発言も消えるので、手順書では`keep`のまま`drop`で1つずつ消す）も受け取り、話者ごとにSRTと修正一覧を書く |

エラーは`error`（種類）と`message`（説明）で返します。種類は`path_not_allowed`・`file_not_found`・`unsupported_format`・`vertical_video`（縦動画は未対応）・`model_not_ready`（文字起こしのプログラムがないか、指定したモデルのフォルダーがそろっていない）・`not_enough_space`（モデルを置く空き容量が足りない）・`ffmpeg_not_found`（ffmpegかffprobeが見つからない）・`permission_denied`（macOSが元のファイルを読むのか、元のフォルダーに書き込むのを止めた。システム設定の「プライバシーとセキュリティ」→「ファイルとフォルダ」で許可し、反映されなければアプリを開き直す。ファイルやフォルダーの権限が足りないときもこのエラーになる）・`unsupported_mac`（Apple SiliconでmacOS 14以降のMacではない。`transcribe_start`が最初に確かめるので、モデルをダウンロードする前に断る）・`job_not_found`・`job_not_done`（文字起こしが終わっていない）・`not_stereo`（`split: "left_right"`なのに、左右2チャンネルの音声ではない）・`not_two_speakers`（左右に1人ずつの収録ではない。`transcribe_start`は左右が同じ音か片側に話し声がないときに返し、`get_text`と`build_srt`は左右の音量の差から2人を見分けられなかったときに返す）です。ほかに、呼び出しが取り消されたときは`cancelled`、サーバーの中で予期しないエラーが起きたときは`internal_error`を返します。

`build_srt`は`元の名前.srt`と`元の名前_修正一覧.md`を書きます。同じ名前のファイルがあっても、cohere-srtが書いたまま変わっていないものだけを置き換えます。そうでなければ消さずに`元の名前_2.srt`などに書きます。修正は呼ぶたびに文字起こしの結果から当て直します。

### 文字起こしの設定

`fluidaudiocli`を`cohere-transcribe <16kHzモノラルのwav> --model 2.0 --model-dir <モデル> --language ja --transcript-mode verbatim --timestamps`で呼びます。モデル2.0、日本語、逐語（言いよどみも残す）、単語の時刻付きです。標準出力をそのまま`cohere_raw.txt`として残し、そこから1字ごとの時刻を出します。

### 話者ごとに分けるジョブ（`split: "left_right"`）

- **受け付けの判定**（`src/stereo/inspect.ts`）：`split`が`none`でない`transcribe_start`のたびに、1本目の音声の20%・50%・80%の位置から20秒ずつを16kHzのステレオで読み、`two_speakers`（左右に1人ずつ）・`mixed_stereo`（左右が混ざっている）・`dual_mono`（左右が同じ音）・`one_side_silent`（片側に話し声がない）・`not_stereo`のどれかに決めます（55分の収録で0.2秒ほど）。`split`を省いて`two_speakers`なら提案を返し、`left_right`で`dual_mono`・`one_side_silent`なら`not_two_speakers`で断ります。`mixed_stereo`は、注意を添えて分けます。
- **文字起こし**：左右をそれぞれ16kHzモノラルにして、同じ設定で2回文字起こしします。ジョブのフォルダーには`cohere_raw.L.txt`・`cohere_raw.R.txt`（生の文字起こし）、`levels.f64`（10msごとの左右の音量）、`speakers.json`（最後に書く印）が残ります。`speakers.json`がなければ、左と右のあいだで止まったジョブとみなし、文字起こしし直します。音量は、元のファイルから32ビットのステレオで読んで作ります（55分の収録で3秒ほど。読んだ音声はディスクに書かず、音量だけを`levels.f64`に書きます）。
- **かぶりの判定**（`src/stereo/bleed/`）：言葉ごとに左右の音量の差を見て、相手の声のかぶりと判定した言葉を除きます。判定は`get_text`と`build_srt`が結果を読むときに行い、規則の版（`BLEED_RULE_VERSION`）を読み込みのキャッシュのキーに入れます。規則を変えても、文字起こしはやり直しません。試験の正解のファイルは、作り話の文と合成の音量で作ってあります（収録の一部は入れていません）。
- **ジョブid**：分けないジョブのidと結果の使い回しは、話者分けを足す前と同じです。話者分けのジョブは、記録の版（`version: 2`）を変えてあります。
- **試験の素材**：`scripts/make-stereo-fixtures.sh test/fixtures/media`で、`audio.wav`（合成の音声）から左右の素材（2人の収録・混ざった収録・左右が同じ音・片側が無音・音声トラック2本のmp4）を作ります。

古い版（v0.1.0）と同じモデルとジョブのフォルダーを使うときの注意です。

- 古い版は、話者分けのジョブの記録を読むたびに「壊れたジョブの記録を無視します」と警告します。害はありません。
- このサーバーが話者分けの途中で落ちたら、古い版より先にこのサーバーを起動し直してください。古い版は、話者分けのジョブの記録からは、残った`fluidaudiocli`を止められません。同じ`fluidaudiocli`を使う設定なら、自分と同じパスのプロセスを探して止める仕組みで止まります。困るのは、2つのサーバーが別の`fluidaudiocli`を使うとき（Claude Desktopの拡張に入ったものと、ソースから動かすサーバーなど）だけです。

### 1行の字数とフォントサイズ

`build_srt`は、Premiereに設定するフォントサイズの上限（`font_size_max`）も返します。字幕の1行が画面の横幅の90%に収まるよう、横幅W・フォントサイズpのとき、1行の字数をfloor(W × 0.9 ÷ p)と考えます。字数を守れる最大のpは、floor(W × 0.9 ÷ 字数)です。動画なら、実際の横幅での上限も返します。

| 1行の字数 | FHD（1920px） | 4K（3840px） |
| --- | --- | --- |
| 13字 | 132px | 265px |
| 16字 | 108px | 216px |
| 20字 | 86px | 172px |
| 24字 | 72px | 144px |

文字起こしの速さは、M4（24GB）で実時間の約11倍です（55分の収録で約5分）。文に分ける処理は55分の収録で約1秒、字幕の組み立ては約0.05秒です。

## /srtスキル

`skills/srt/SKILL.md`は、Claudeがこの4つのツールを使って字幕を作るための手順です。行数と字数の聞き方、大きさ（px）から字数への換算、直す誤りと直さない誤りの区別、報告の中身を書いてあります。

Claude Codeで使うときは、`skills/srt/`を`~/.claude/skills/srt/`に置きます。

Claude Desktopのチャット（claude.ai）向けのスキルjp-srtは、`node scripts/make-chat-skill.mjs`で`build/jp-srt-skill.zip`に作ります。手順の本文は`skills/srt/SKILL.md`と共有し、`<!-- setup -->`と`<!-- allow -->`で囲んだ部分（ツールがないときの案内と、許可するフォルダーの足し方）だけを`skills/chat/`の文に差し替えます。サーバーの名前cohere-srtは、jp-srtに置き換えます。アップロードの手順は、上の「入れ方」のとおりです（2026-12-16に、公式の資料と日本語の画面で確かめた）。チャットでもClaude DesktopのCodeタブでも`/jp-srt`で呼べます（候補には`/jp-srt:jp-srt`と出ることもあります）。「字幕を作って」などの依頼なら、呼ばなくても使われます。

ZIPは、直下に`jp-srt/`フォルダーがあり、その中に`SKILL.md`がある形です。フォルダー名と`name`は同じでなければなりません。descriptionは200字以内に収めています（公式の資料には1,024字と200字の2つの上限が書かれていて、厳しいほうに合わせています）。

アップロードしたスキルから、同じ会話で拡張jp-srtのツールを呼べることは、2026-12-16に別のMacで確かめました（チャットとCodeタブの両方）。スキルを入れなくても、拡張のツールだけで最後まで通ります。

## 開発

単体テスト（vitest 5）には、Node.js 22.12以上が要ります。

```sh
npm test               # 単体テスト（vitest）
npm run test:coverage  # 網羅率つき
npm run typecheck      # 型の検査（本体とテスト）
```

本物のモデルを使う通しの試験です（`fluidaudiocli`とモデルが要ります）。

```sh
npm run e2e -- 音声.wav                       # 受け付けから SRT の書き出しまで、結果の使い回し、エラー
npm run e2e:split                             # 話者分け：断る・聞く・左右の文字起こし・話者ごとの SRT・使い回し（既定は合成の2人の収録）
npm run e2e:restart -- 長い音声.wav           # 文字起こしの途中でサーバーが止まったときの引き継ぎ
npm run e2e:shutdown                          # クライアントが突然いなくなったときの片付け（偽の CLI を使う）
node scripts/e2e-download.mjs                 # 初回のダウンロード：途中で強制終了し、起動し直して続きから（手元の配り元、一時フォルダに4.3GB）
scripts/make-speech.sh 長い音声.wav 8         # 試験用の音声を macOS の say で作る
```

通しの試験は、手元のモデルを使います。既定は、サーバーが初回に落とした置き場所（`~/Library/Application Support/cohere-srt/models/cohere-transcribe-2.0-coreml/<リビジョン>/f16`）なので、先に一度サーバーでモデルを落とすか、`COHERE_SRT_MODEL_DIR`で指定します。音声を渡さないときの既定（`~/asr-bench/smoke/ja.wav`）も作者の開発機のものです。`E2E_DOWNLOAD=1`なら指定せず、ダウンロードから試します。`E2E_BUNDLE`に展開した拡張のフォルダーを渡すと、拡張と同じ起動のしかたで試します。

手元のモデルが固定したリビジョンと同じかは、`node scripts/verify-model-manifest.mjs <f16のフォルダー>`で確かめます。`--seed`を付けると、すべて一致したときだけ、自動ダウンロードの置き場所へAPFSのクローンで写します（ディスクはほとんど使いません）。

### 拡張（.mcpb）を作る

```sh
scripts/pack-mcpb.sh   # build/jp-srt-<版>.mcpb
```

`fluidaudiocli`は、FluidAudioのフォルダー（`FLUIDAUDIO_DIR`、既定は作者の開発機の`~/asr-bench/FluidAudio-0.18.7`）で、先に`swift build -c release`で作っておきます。同梱しているのはFluidAudio v0.18.7です（2026-12-16に、v0.18.6のあとの21da845で作ったものと、日本語の7秒と62分の音声で出力が1バイトも違わないことを確かめた）。スクリプトは`dist`を消してから作り直し、`src`のすべてのファイルが拡張に入ったかを確かめます。

配布するときの名前はjp-srtです。`mcpb/manifest.json`の`name`は、配ったあとは変えません（Claude Desktopが別の拡張とみなします）。`fluidaudiocli`とFluidAudioのライセンス、npmのパッケージのライセンスの全文（`THIRD_PARTY_NOTICES.md`）を同梱します。ffmpegとモデルは同梱しません。

Premiereでの見え方は、`node scripts/make-premiere-check.mjs`（先に`npm run build`）で確かめます。`build/premiere-check/`に、上の表の4つの字数それぞれで1行を上限まで埋めたSRTと、手順書（`CHECKLIST.md`）ができます。表のフォントサイズで読み込み、行が画面の90%に収まるかを見ます。

### 公開する（GitHubのReleases）

1. `package.json`と`mcpb/manifest.json`の`version`をそろえて上げます。
2. `npm run typecheck`と`npm test`、`npm run e2e`を通します。
3. `scripts/pack-mcpb.sh`で`build/jp-srt-<版>.mcpb`を、`node scripts/make-chat-skill.mjs`で`build/jp-srt-skill.zip`を作ります。拡張は`E2E_BUNDLE`に展開して試します。
4. 2つのファイルをReleasesに上げます。

```sh
gh release create v<版> build/jp-srt-<版>.mcpb build/jp-srt-skill.zip --title "jp-srt <版>"
```

署名とAppleの公証はしていません。ダウンロードした`.mcpb`をClaude Desktopに入れても、中の`fluidaudiocli`はmacOSに止められないことを確かめています（Claude Desktopが展開したファイルには、ダウンロードの印が付かない）。

`test/fixtures/media/`の短い動画と音声は`npm run fixtures`で作り直せます。元にする音声は`COHERE_SRT_SAMPLE_WAV`で指定します。

## 字幕の組み立て（`src/srt/`）

Pythonで書いた試作（`jsub.py`のbuild・checkと、`cohere2words.py`のconvert・text・apply）をTypeScriptに移したものです。同じ入力から、試作と1バイトも違わない本文を出します。SRTと点検結果は、句読点を残す設定（`punctuation`が`keep`）なら試作と1バイトも違いません。既定の`space`では、字幕の切れ目と時刻は同じまま、SRTの句読点だけを半角スペースに置き換え、そのSRTを点検します。

| ファイル | 中身 |
| --- | --- |
| `transcript.ts`・`align.ts` | `fluidaudiocli`の出力を読み、本文の1字ごとに時刻を付ける |
| `sentences.ts`・`convert.ts` | 文に分ける。番号付きの本文（Claudeが読む形）を作る |
| `corrections.ts` | Claudeの修正を当て、直した文に時刻を付け直す。修正一覧（Markdown）を作る |
| `phrases.ts`・`layout.ts`・`retime.ts` | BudouXの文節で字幕に切り分け、行を割り、表示時間を整える |
| `check.ts`・`srtFile.ts`・`build.ts` | SRTを書き、読み直して点検する |
| `punctuation.ts` | 書き出す直前に、SRTの「、」「。」を半角スペースにし、行頭・行末では消す（試作にはない） |
| `py.ts`・`difflib.ts`・`width.ts` | Pythonと同じ結果にするための部品（丸め、合計、空白、差分、文字幅） |

### 試作との一致の確かめ方

`test/fixtures/golden/`のJSONは、試作の関数を直接呼んで作った基準です。入力はすべて合成した文章です。テストは、TypeScript版の出力がこの基準と同じかを比べます。試作には句読点の置き換えがないので、SRTを基準と比べるときは句読点を残す設定（`keep`）で組みます。

基準を作り直すには、試作のスクリプトが要ります。試作はこのリポジトリーに入っていないため、基準は作り直さずに同梱したものを使ってください。

```sh
# 試作のあるフォルダーを1つ目の引数に渡す
uv run --quiet --with budoux==0.10.5 python -I scripts/golden/make_unit_fixtures.py ../ test/fixtures/golden
```

長い収録での一致は`test/srt/sample.test.ts`で確かめます。基準（`test/fixtures/golden/sample/`）は実際の講演の文字起こしから作るので公開していません。基準がない環境では、このテストは飛ばされます。

### 試作から意図して変えたところ

- 本文の時刻で秒が60.0になるとき、分に繰り上げる（試作は`0:00:60.0`と出す）。
- 修正で文が空になるときは、その修正を当てずに返す（試作はエラーで止まる）。
- 修正一覧の表の中の`|`と改行を書き換え、表が崩れないようにする。
- SRTの「、」「。」を半角スペースにし、続いた空白は1つにまとめ、行頭・行末の空白は消す（既定）。字幕の切れ目と時刻を決めたあとで置き換えるので、読点での改行の判断は試作と同じ。`build_srt`に`punctuation: keep`を渡すと、試作と同じSRTになる。
- 字幕を組めない設定はエラーにする（試作は確かめずに進み、字幕が0枚になったり止まらなくなったりする）。対象は、行数が1以上の整数でないとき、1行の字数が1未満のとき、フレームレートが0以下のとき、1行の幅に1字も入らないとき、句読点の扱いが`space`か`keep`でないとき。
- 単語の行の時刻が数として読めないときはエラーにする。時刻の数字はASCIIだけを受け付ける。字幕の時刻が数でない（NaNなど）ときも、SRTに書かずにエラーにする。

## 依存しているもの

| 部品 | 用途 | ライセンス |
| --- | --- | --- |
| `@modelcontextprotocol/server` | MCPサーバー | Apache-2.0 |
| `zod` | ツールの入力の検査 | MIT |
| `budoux` 0.10.5 | 文節の区切り | Apache-2.0 |
| FluidAudio（`fluidaudiocli`） | 文字起こしの実行 | Apache-2.0 |
| Cohere Transcribe 2（Core ML版） | 文字起こしのモデル | Apache-2.0 |
| ffmpeg・ffprobe | 音声の取り出しと、動画の向きと長さの判定 | 同梱しない。各自で入れる（Homebrewのものは GPL） |

### 配布するときのライセンス（2026-12-16 に確かめた）

| 部品 | 拡張での扱い | ライセンス | 対応 |
| --- | --- | --- | --- |
| npmのパッケージ（26個） | 同梱 | Apache-2.0 5・BSD-2-Clause 12・ISC 3・MIT 6 | すべて許容型。全文を`THIRD_PARTY_NOTICES.md`に入れる。NOTICEのファイルを持つものはない |
| `budoux` 0.10.5 | 同梱 | Apache-2.0 | パッケージにLICENSEのファイルがないので、Apache-2.0の全文を補う |
| FluidAudio（`fluidaudiocli`） | 同梱（ビルドした実行ファイル） | Apache-2.0 | `licenses/FluidAudio/`にLICENSEと、取り込んでいる部品のライセンス（`ThirdPartyLicenses/`）、ビルドしたコミットを入れる。Swiftの外部の依存はない |
| Cohere Transcribe 2.0（Core ML版） | 同梱しない。初回に利用者のMacがHugging Faceからダウンロード | Apache-2.0（元の`CohereLabs/cohere-transcribe-2.0`も同じ。利用の申請は要らない） | 拡張の説明に、Cohere社の公式のものではないと書く |
| ffmpeg・ffprobe | 同梱しない | Homebrewのものは`--enable-gpl`（x264・x265入り） | 同梱しないので、GPLの義務は拡張にかからない |

`budoux`は版を固定しています。版が変わると文節の区切りが変わり、字幕の切れ目が試作と合わなくなるためです。

## ライセンス

[MIT](LICENSE)
