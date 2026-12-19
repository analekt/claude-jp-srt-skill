#!/bin/bash
# テスト用の fluidaudiocli の代わり。2.3GB のモデルなしで、待機・実行・完了・失敗を再現する
#   FAKE_CLI_SLEEP      : 結果を出すまでに待つ秒数（既定 0）
#   FAKE_CLI_EXIT       : 0 以外なら、その終了コードで失敗する
#   FAKE_CLI_ARGS_FILE  : 受け取った引数を1行ずつ書き出すファイル（呼ばれるたびに書き直す）
#   FAKE_CLI_CALLS_FILE : 呼ばれるたびに、受け取った音声のパスを1行書き足すファイル
#   FAKE_CLI_ARGS_LOG   : 呼ばれるたびに、受け取った引数をタブでつないだ1行を書き足すファイル
#   FAKE_CLI_KEEP_DIR   : 受け取った音声を、同じ名前でこのフォルダに写す（どの音が届いたかを調べる試験で使う）
#   FAKE_CLI_STDERR_NOTE: 1 なら、はじめに受け取った音声のファイル名を標準エラーに書く（ログを調べる試験で使う）
#   FAKE_CLI_EMPTY      : 1 なら何も出力せずに正常終了する
#   FAKE_CLI_EMPTY_SIDE : L か R なら、その側の音声のときだけ、何も出力せずに正常終了する
#   FAKE_CLI_FAIL_SIDE  : L か R なら、その側の音声（audio.L.wav・audio.R.wav）のときだけ失敗する
#   FAKE_CLI_PID_FILE   : 自分のプロセス番号を書き出すファイル（中断の試験で、止まったかを確かめる）
# 右の音声（audio.R.wav）には cohere_raw.sample.R.txt を、ほかの音声には cohere_raw.sample.txt を出す
set -u
if [ -n "${FAKE_CLI_PID_FILE:-}" ]; then
  echo "$$" > "$FAKE_CLI_PID_FILE"
fi
if [ "${1:-}" != "cohere-transcribe" ]; then
  echo "[ERROR] unknown command: ${1:-}" >&2
  exit 64
fi
audio="${2:-}"
if [ ! -s "$audio" ]; then
  echo "[ERROR] [FluidAudio.CohereMixed] audio not found: $audio" >&2
  exit 1
fi
if [ -n "${FAKE_CLI_ARGS_FILE:-}" ]; then
  printf '%s\n' "$@" > "$FAKE_CLI_ARGS_FILE"
fi
if [ -n "${FAKE_CLI_CALLS_FILE:-}" ]; then
  printf '%s\n' "$audio" >> "$FAKE_CLI_CALLS_FILE"
fi
if [ -n "${FAKE_CLI_ARGS_LOG:-}" ]; then
  (IFS=$'\t'; printf '%s\n' "$*") >> "$FAKE_CLI_ARGS_LOG"
fi
if [ -n "${FAKE_CLI_KEEP_DIR:-}" ]; then
  cp "$audio" "$FAKE_CLI_KEEP_DIR/$(basename "$audio")"
fi
if [ "${FAKE_CLI_STDERR_NOTE:-0}" = "1" ]; then
  echo "[INFO] [FluidAudio.CohereMixed] fake note: $(basename "$audio")" >&2
fi
side=""
case "$audio" in
  */audio.L.wav) side="L" ;;
  */audio.R.wav) side="R" ;;
esac
sleep "${FAKE_CLI_SLEEP:-0}"
if [ "${FAKE_CLI_EXIT:-0}" != "0" ]; then
  echo "[WARN] [FluidAudio.CohereMixed] loading models" >&2
  echo "[ERROR] [FluidAudio.CohereMixed] cohere-transcribe failed: fake failure" >&2
  exit "$FAKE_CLI_EXIT"
fi
if [ -n "$side" ] && [ "${FAKE_CLI_FAIL_SIDE:-}" = "$side" ]; then
  echo "[ERROR] [FluidAudio.CohereMixed] cohere-transcribe failed: fake failure on side $side" >&2
  exit 3
fi
if [ "${FAKE_CLI_EMPTY:-0}" = "1" ]; then
  exit 0
fi
if [ -n "$side" ] && [ "${FAKE_CLI_EMPTY_SIDE:-}" = "$side" ]; then
  exit 0
fi
if [ "$side" = "R" ]; then
  cat "$(dirname "$0")/cohere_raw.sample.R.txt"
else
  cat "$(dirname "$0")/cohere_raw.sample.txt"
fi
