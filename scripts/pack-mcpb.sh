#!/bin/bash
# Claude Desktop の拡張（.mcpb）を作る。
#   scripts/pack-mcpb.sh            → build/jp-srt-<版>.mcpb（配布するときの名前は jp-srt）
# FLUIDAUDIO_DIR で FluidAudio のフォルダを指定する（既定は ~/asr-bench/FluidAudio-0.18.7。タグ v0.18.7 を取り出したもの）。
# fluidaudiocli は先に swift build -c release で作っておく。
# ffmpeg とモデルは同梱しない（ffmpeg は各自で brew install ffmpeg、モデルは初回にダウンロード）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FLUID="${FLUIDAUDIO_DIR:-$HOME/asr-bench/FluidAudio-0.18.7}"
CLI="$FLUID/.build/release/fluidaudiocli"
VERSION="$(node -p "require('$ROOT/package.json').version")"
MANIFEST_VERSION="$(node -p "require('$ROOT/mcpb/manifest.json').version")"
STAGE="$ROOT/build/mcpb"
OUT="$ROOT/build/jp-srt-$VERSION.mcpb"
MCPB=(npx -y @anthropic-ai/mcpb@2.1.2)

if [ "$VERSION" != "$MANIFEST_VERSION" ]; then
  echo "package.json（$VERSION）と mcpb/manifest.json（$MANIFEST_VERSION）の版が違います" >&2
  exit 1
fi
[ -x "$CLI" ] || { echo "fluidaudiocli がありません: $CLI" >&2; exit 1; }
[ -f "$FLUID/LICENSE" ] || { echo "FluidAudio の LICENSE がありません: $FLUID/LICENSE" >&2; exit 1; }
echo "同梱する FluidAudio: $( [ "$(git -C "$FLUID" rev-parse --show-toplevel 2>/dev/null)" = "$(cd "$FLUID" && pwd -P)" ] && git -C "$FLUID" describe --tags --always || echo 不明)（${FLUID}）"

cd "$ROOT"
# 前のビルドの残り（消したファイルの .js など）を入れないよう、作り直す
rm -rf dist
npm run -s build

rm -rf "$STAGE" "$OUT"
mkdir -p "$STAGE/bin" "$STAGE/licenses/FluidAudio"
cp -R dist "$STAGE/dist"
cp package.json package-lock.json LICENSE mcpb/manifest.json "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)

cp "$CLI" "$STAGE/bin/fluidaudiocli"
chmod 755 "$STAGE/bin/fluidaudiocli"
cp "$FLUID/LICENSE" "$STAGE/licenses/FluidAudio/LICENSE"
cp -R "$FLUID/ThirdPartyLicenses" "$STAGE/licenses/FluidAudio/ThirdPartyLicenses"
# FLUIDAUDIO_DIR が git で取り出したフォルダそのもののときだけ、ビルドしたコミットを記録する（上のフォルダの git を拾わない）
if [ "$(git -C "$FLUID" rev-parse --show-toplevel 2>/dev/null)" = "$(cd "$FLUID" && pwd -P)" ]; then
  git -C "$FLUID" rev-parse HEAD > "$STAGE/licenses/FluidAudio/COMMIT"
else
  echo "FLUIDAUDIO_DIR が git で取り出したフォルダではないので、licenses/FluidAudio/COMMIT は入れません" >&2
fi

node scripts/third-party-notices.mjs "$STAGE" "$FLUID/LICENSE" "$STAGE/THIRD_PARTY_NOTICES.md"

"${MCPB[@]}" validate "$STAGE/manifest.json"
"${MCPB[@]}" pack "$STAGE" "$OUT"

# zip にしたときに実行の権限が落ちると、拡張で fluidaudiocli が起動できない
PERM="$(unzip -Z "$OUT" bin/fluidaudiocli | awk '{print $1}')"
case "$PERM" in
  ?rwx*|-rwx*) echo "bin/fluidaudiocli の権限: $PERM" ;;
  *) echo "bin/fluidaudiocli に実行の権限がありません（${PERM}）" >&2; exit 1 ;;
esac
# src のファイルが、すべて dist の .js として拡張に入っているか（古いビルドを配らない）
LISTED="$(unzip -Z1 "$OUT")"
MISSING=0
while IFS= read -r ts; do
  js="dist/${ts#src/}"; js="${js%.ts}.js"
  if ! grep -qxF "$js" <<<"$LISTED"; then echo "拡張に入っていません: $js" >&2; MISSING=1; fi
done < <(find src -name '*.ts' ! -name '*.d.ts' | sort)
[ "$MISSING" = 0 ] || exit 1
echo "できました: $OUT ($(du -h "$OUT" | cut -f1))"
