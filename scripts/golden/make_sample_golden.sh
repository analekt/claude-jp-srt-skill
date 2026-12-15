#!/bin/bash
# 55分のサンプルで、試作（cohere2words.py・jsub.py）の出力を TypeScript 版の基準として残す。
#   使い方: scripts/golden/make_sample_golden.sh <試作のあるフォルダー> <名前.cohere_raw.txt> <出力フォルダー>
#   修正一覧の見出しには、入力のファイル名から「.cohere_raw.txt」を除いた名前を使う。
#   出力フォルダに corrections.json を先に置いておくこと（修正の当て方の基準になる）。
set -euo pipefail
ROOT=$(cd "$1" && pwd)
RAW=$2
OUT=$3
NAME=$(basename "$RAW" .txt)
NAME=${NAME%.cohere_raw}
PY=(uv run --quiet --with budoux==0.10.5 python -I)
mkdir -p "$OUT"
[ -s "$OUT/corrections.json" ] || { echo "$OUT/corrections.json がありません" >&2; exit 1; }
[ "$RAW" -ef "$OUT/cohere_raw.txt" ] || cp "$RAW" "$OUT/cohere_raw.txt"

"${PY[@]}" "$ROOT/cohere2words.py" convert "$OUT/cohere_raw.txt" -o "$OUT/words.json" 2> "$OUT/convert_log.txt"
"${PY[@]}" "$ROOT/cohere2words.py" text "$OUT/words.json" > "$OUT/text.tsv"
"${PY[@]}" "$ROOT/cohere2words.py" apply "$OUT/words.json" "$OUT/corrections.json" \
  -o "$OUT/words_fixed.json" --report "$OUT/修正一覧.md" --name "$NAME" 2> "$OUT/apply_log.txt"
"${PY[@]}" "$ROOT/cohere2words.py" text "$OUT/words_fixed.json" > "$OUT/text_fixed.tsv"

# 名前 入力 字数 行数 [fps]
build() {
  local name=$1 words=$2 width=$3 lines=$4 fps=${5:-}
  local extra=()
  [ -n "$fps" ] && extra=(--fps "$fps")
  "${PY[@]}" "$ROOT/jsub.py" build "$OUT/$words" -o "$OUT/$name.srt" --width "$width" --lines "$lines" \
    ${extra[@]+"${extra[@]}"} 2> "$OUT/$name.build_log.txt"
  "${PY[@]}" "$ROOT/jsub.py" check "$OUT/$name.srt" --width "$width" --lines "$lines" > "$OUT/$name.check.txt" || true
}

build w20l2 words.json 20 2
build w20l1 words.json 20 1
build w13l2 words.json 13 2
build w13l1 words.json 13 1
build w16l2 words.json 16 2
build w16l1 words.json 16 1
build w24l2 words.json 24 2
build w24l1 words.json 24 1
build w20l2_fps words.json 20 2 29.97
build w20l2_fixed words_fixed.json 20 2
head -1 "$OUT"/*.check.txt
