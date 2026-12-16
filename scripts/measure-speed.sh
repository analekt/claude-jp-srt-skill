#!/bin/bash
# fluidaudiocli（Cohere Transcribe 2.0）の速さを測る。進み具合の見積もりに使う
#   measure-speed.sh OUT_DIR [REPEAT]
#   短い音声（約7秒）と、speech-ja.txt を REPEAT 回つないだ音声（既定 4）で測り、
#   OUT_DIR/speed.tsv に「名前  音声の秒数  実時間の秒数」を書く
set -uo pipefail
OUT="${1:?出力フォルダを指定してください}"
REPEAT="${2:-4}"
HERE="$(cd "$(dirname "$0")" && pwd)"
CLI="${COHERE_SRT_CLI:-$HOME/asr-bench/FluidAudio/.build/release/fluidaudiocli}"
# 既定は、サーバーが初回に落としたモデル（リビジョンは src/modelManifest.ts の MODEL_REVISION）
MODEL="${COHERE_SRT_MODEL_DIR:-$HOME/Library/Application Support/cohere-srt/models/cohere-transcribe-2.0-coreml/3f6bb6d6f043ce1b3f642a1e879f3aea01ece01c/f16}"
mkdir -p "$OUT"

"$HERE/make-speech.sh" "$OUT/long.wav" "$REPEAT"
cp "$HOME/asr-bench/smoke/ja.wav" "$OUT/short.wav"

printf 'name\taudio_sec\twall_sec\texit\n' > "$OUT/speed.tsv"
for name in short short long; do
  wav="$OUT/$name.wav"
  dur="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$wav")"
  t0="$(perl -MTime::HiRes=time -e 'printf "%.3f", time')"
  "$CLI" cohere-transcribe "$wav" --model 2.0 --model-dir "$MODEL" --language ja \
    --transcript-mode verbatim --timestamps > "$OUT/$name.raw.txt" 2> "$OUT/$name.log.txt"
  code=$?
  t1="$(perl -MTime::HiRes=time -e 'printf "%.3f", time')"
  wall="$(echo "$t1 - $t0" | bc)"
  printf '%s\t%.2f\t%.2f\t%d\n' "$name" "$dur" "$wall" "$code" | tee -a "$OUT/speed.tsv"
done
