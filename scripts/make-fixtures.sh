#!/bin/bash
# ffprobe の判定（横・縦・回転・カバー画像・音声なし）を試すための短い素材を作る
#   make-fixtures.sh OUT_DIR
set -euo pipefail
OUT="${1:?出力フォルダを指定してください}"
SRC="${COHERE_SRT_SAMPLE_WAV:-$HOME/asr-bench/smoke/ja.wav}"
mkdir -p "$OUT"
FF=(ffmpeg -v error -y)

# 横長の動画（1920x1080、29.97fps）
"${FF[@]}" -f lavfi -i "testsrc=size=1920x1080:rate=30000/1001" -i "$SRC" -shortest \
  -c:v libx264 -pix_fmt yuv420p -preset ultrafast -c:a aac "$OUT/landscape.mp4"

# 縦長の動画（1080x1920、30fps）
"${FF[@]}" -f lavfi -i "testsrc=size=1080x1920:rate=30" -i "$SRC" -shortest \
  -c:v libx264 -pix_fmt yuv420p -preset ultrafast -c:a aac "$OUT/portrait.mp4"

# 1920x1080 で記録し、再生時に90度回す動画（スマートフォンの縦撮り）
"${FF[@]}" -display_rotation 90 -i "$OUT/landscape.mp4" -c copy "$OUT/rotated.mp4"

# 音声のない動画
"${FF[@]}" -f lavfi -i "testsrc=size=1280x720:rate=25" -t 2 \
  -c:v libx264 -pix_fmt yuv420p -preset ultrafast "$OUT/noaudio.mp4"

# カバー画像つきの mp3（ffprobe では映像のストリームとして見える）
"${FF[@]}" -f lavfi -i "testsrc=size=300x300:rate=1" -frames:v 1 "$OUT/cover.png"
"${FF[@]}" -i "$SRC" -i "$OUT/cover.png" -map 0:a -map 1:v -c:a libmp3lame -q:a 6 \
  -c:v png -disposition:v attached_pic -id3v2_version 3 "$OUT/cover.mp3"
rm "$OUT/cover.png"

# 音声だけの素材
"${FF[@]}" -i "$SRC" -c:a aac "$OUT/audio.m4a"
cp "$SRC" "$OUT/audio.wav"

# 音声として読めないファイル（拡張子だけ mp3）
printf 'not audio\n' > "$OUT/broken.mp3"

for f in "$OUT"/*; do
  printf '%s\n' "$(basename "$f")"
done
