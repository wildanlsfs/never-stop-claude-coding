#!/bin/sh
# Pasang TinyASR (Apache 2.0) untuk tombol suara nscc. Butuh curl, cargo, dan compiler C.
set -eu
REV=82df8aaa266baacd80f54f80459028dd24e55b31
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST="$HOME/.cache/nscc-tinyasr"
SRC=$(mktemp -d)
trap 'rm -rf "$SRC"' EXIT
curl -fsSL --max-time 600 "https://codeload.github.com/dkaraush/tinyasr/tar.gz/$REV" -o "$SRC/src.tgz"
tar -xzf "$SRC/src.tgz" -C "$SRC" --strip-components 1
(cd "$SRC" && cargo build --release --features c-api)
mkdir -p "$DEST"
cc -O2 -I"$SRC/include" "$ROOT/native/tinyasr-cli.c" "$SRC/target/release/libtinyasr.a" -o "$DEST/nscc-tinyasr"
for f in id-ms.tzf en-ru-uk.tzf silero_vad.onnx; do gunzip -c "$SRC/models/$f.gz" > "$DEST/$f"; done
echo "TinyASR terpasang di $DEST"
