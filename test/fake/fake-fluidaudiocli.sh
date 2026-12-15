#!/bin/bash
# テスト用の fluidaudiocli の代わり。2.3GB のモデルなしで、待機・実行・完了・失敗を再現する
#   FAKE_CLI_SLEEP     : 結果を出すまでに待つ秒数（既定 0）
#   FAKE_CLI_EXIT      : 0 以外なら、その終了コードで失敗する
#   FAKE_CLI_ARGS_FILE : 受け取った引数を1行ずつ書き出すファイル
#   FAKE_CLI_EMPTY     : 1 なら何も出力せずに正常終了する
#   FAKE_CLI_PID_FILE  : 自分のプロセス番号を書き出すファイル（中断の試験で、止まったかを確かめる）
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
sleep "${FAKE_CLI_SLEEP:-0}"
if [ "${FAKE_CLI_EXIT:-0}" != "0" ]; then
  echo "[WARN] [FluidAudio.CohereMixed] loading models" >&2
  echo "[ERROR] [FluidAudio.CohereMixed] cohere-transcribe failed: fake failure" >&2
  exit "$FAKE_CLI_EXIT"
fi
if [ "${FAKE_CLI_EMPTY:-0}" = "1" ]; then
  exit 0
fi
cat "$(dirname "$0")/cohere_raw.sample.txt"
