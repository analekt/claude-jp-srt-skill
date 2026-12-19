#!/bin/bash
# 話者分け（左右に1人ずつの2人）の判定と文字起こしを試すための、短いステレオの素材を作る
#   make-stereo-fixtures.sh OUT_DIR
# 元は試験用の合成の音声（test/fixtures/media/audio.wav、6.9秒、16kHzモノラル）だけで、収録の一部は使わない。
# その前半（A）と後半（B）を、別の2人の発話に見立てて左右に置く：
#   左の人の声 ＝ A・無音・B・無音、右の人の声 ＝ 無音・B・無音・A（同じ時刻に同じことばが重ならない）
set -euo pipefail
OUT="${1:?出力フォルダを指定してください}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${COHERE_SRT_STEREO_SRC:-$HERE/../test/fixtures/media/audio.wav}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT"
FF=(ffmpeg -v error -y)

# 半分に切る位置（ことばの切れ目のあたり）と、後半の長さ
CUT=3.6
TOTAL="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$SRC")"
REST="$(echo "$TOTAL - $CUT" | bc -l)"

"${FF[@]}" -i "$SRC" -t "$CUT" -ac 1 -ar 16000 -c:a pcm_s16le "$TMP/a.wav"
"${FF[@]}" -ss "$CUT" -i "$SRC" -ac 1 -ar 16000 -c:a pcm_s16le "$TMP/b.wav"
"${FF[@]}" -f lavfi -i anullsrc=r=16000:cl=mono -t "$CUT" -c:a pcm_s16le "$TMP/quiet_a.wav"
"${FF[@]}" -f lavfi -i anullsrc=r=16000:cl=mono -t "$REST" -c:a pcm_s16le "$TMP/quiet_b.wav"

concat() {
  local out="$1"; shift
  : > "$TMP/list.txt"
  for part in "$@"; do echo "file '$TMP/$part.wav'" >> "$TMP/list.txt"; done
  "${FF[@]}" -f concat -safe 0 -i "$TMP/list.txt" -c:a pcm_s16le "$TMP/$out.wav"
}
concat left a quiet_b b quiet_a
concat right quiet_a b quiet_b a

# 左の人の声と右の人の声を、左右に置いて混ぜる（pan の係数：c0＝左の人、c1＝右の人）
stereo() {
  local gains="$1" out="$2"; shift 2
  "${FF[@]}" -i "$TMP/left.wav" -i "$TMP/right.wav" \
    -filter_complex "[0:a][1:a]amerge=inputs=2,pan=stereo|$gains[o]" -map "[o]" "$@" "$OUT/$out"
}

# 2人が左右に分かれた収録：相手の声が、自分のマイクに15dB小さく入る（実際の収録は10〜15dB）
stereo "c0=c0+0.18*c1|c1=c1+0.18*c0" stereo_two_speakers.mp3 -c:a libmp3lame -b:a 128k
# 左右に混ざった収録：どちらの側にも、相手の声が半分近くの大きさで入る
stereo "c0=0.7*c0+0.3*c1|c1=0.3*c0+0.7*c1" stereo_mixed.mp3 -c:a libmp3lame -b:a 128k
# 左右が同じ音（モノラルを左右に分けたもの）
"${FF[@]}" -i "$SRC" -ac 2 -c:a libmp3lame -b:a 128k "$OUT/stereo_dual_mono.mp3"
# 右が無音（デジタルの0。mp3 にすると符号化の雑音が乗るので wav にする）
"${FF[@]}" -i "$SRC" -af "pan=stereo|c0=c0|c1=0*c0" -ar 16000 -c:a pcm_s16le "$OUT/stereo_right_silent.wav"
# 2人の声を、モノラルの音声トラック2本に分けた mp4（1本目しか見ないので、ステレオではない）
"${FF[@]}" -i "$TMP/left.wav" -i "$TMP/right.wav" -map 0:a -map 1:a -c:a aac -b:a 64k "$OUT/two_tracks.mp4"

for f in stereo_two_speakers.mp3 stereo_mixed.mp3 stereo_dual_mono.mp3 stereo_right_silent.wav two_tracks.mp4; do
  printf '%s\n' "$f"
done
