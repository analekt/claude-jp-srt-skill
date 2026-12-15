jp-srtのツール（`transcribe_start`・`transcribe_status`・`get_text`・`build_srt`）が見つからなければ、jp-srtが使えない状態です。次のことを伝えて止めます。

- jp-srtは、MacのClaude Desktopアプリの拡張です。ブラウザーのclaude.aiやスマートフォンのアプリからは使えません。
- 拡張 jp-srt（`jp-srt-<版>.mcpb`）を https://github.com/analekt/claude-jp-srt-skill/releases/latest からダウンロードし、Claude Desktopの設定の「拡張機能」に入れ、オンにしてから、新しいチャットを開く。
- 拡張を入れたあとで、ffmpegが入っていなければ、ターミナルで`brew install ffmpeg`を実行する（Homebrewが無ければ https://brew.sh ）。

**macOSの確認**：デスクトップ・書類・ダウンロード・外付けのドライブにあるファイルを初めて使うとき、macOSが「Claudeから…のファイルへのアクセス権を求められています」と確かめます。確認に答えるまでjp-srtは先へ進めないので、ファイルがそうした場所にあれば、`transcribe_start`を呼ぶ前に「確認が出たら『許可』を押してください」と伝えておきます。

**ファイルの渡し方**：音声や動画をチャットにドラッグすると、アップロードになってjp-srtには届きません。ファイルの絶対パスを貼ってもらいます。FinderでファイルをクリックしてOption＋Command＋Cを押すと、パスをコピーできます。
