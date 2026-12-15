#!/bin/bash
# 試験用の日本語音声（16kHzモノラルwav）を macOS の say で作る
#   make-speech.sh OUT.wav [REPEAT]
#   REPEAT 回だけ scripts/speech-ja.txt の読み上げを、1秒の無音を挟んでつなげる（既定 1）
set -euo pipefail
OUT="${1:?出力wavのパスを指定してください}"
REPEAT="${2:-1}"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say -v Kyoko -f "$HERE/speech-ja.txt" -o "$TMP/one.aiff"
ffmpeg -v error -y -i "$TMP/one.aiff" -ac 1 -ar 16000 -c:a pcm_s16le "$TMP/one.wav"
ffmpeg -v error -y -f lavfi -i anullsrc=r=16000:cl=mono -t 1 -c:a pcm_s16le "$TMP/gap.wav"

: > "$TMP/list.txt"
for ((k = 0; k < REPEAT; k++)); do
  echo "file '$TMP/one.wav'" >> "$TMP/list.txt"
  echo "file '$TMP/gap.wav'" >> "$TMP/list.txt"
done
ffmpeg -v error -y -f concat -safe 0 -i "$TMP/list.txt" -c:a pcm_s16le "$OUT"
printf '%s  %.1f秒\n' "$OUT" "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$OUT")"
