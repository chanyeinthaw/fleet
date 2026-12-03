#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 7 ] || [ "$#" -gt 8 ]; then
  echo "Usage: $0 <screenshot.png> <viewport_w> <x> <y> <w> <h> <out.png> [pad_css_px=8]" >&2
  exit 1
fi

SRC="$1"
VIEWPORT_W="$2"
X="$3"
Y="$4"
W="$5"
H="$6"
OUT="$7"
PAD="${8:-8}"

if ! command -v magick >/dev/null 2>&1; then
  echo "magick (ImageMagick) is required" >&2
  exit 1
fi

read -r IMG_W IMG_H < <(magick identify -format '%w %h\n' "$SRC")

GEOM=$(awk -v iw="$IMG_W" -v ih="$IMG_H" -v vw="$VIEWPORT_W" -v x="$X" -v y="$Y" -v w="$W" -v h="$H" -v pad="$PAD" '
BEGIN {
  scale = iw / vw
  x0 = int((x - pad) * scale)
  y0 = int((y - pad) * scale)
  x1 = int((x + w + pad) * scale + 0.999)
  y1 = int((y + h + pad) * scale + 0.999)
  if (x0 < 0) x0 = 0
  if (y0 < 0) y0 = 0
  if (x1 > iw) x1 = iw
  if (y1 > ih) y1 = ih
  cw = x1 - x0
  ch = y1 - y0
  if (cw < 1) cw = 1
  if (ch < 1) ch = 1
  printf "%dx%d+%d+%d", cw, ch, x0, y0
}')

mkdir -p "$(dirname "$OUT")"
magick "$SRC" -crop "$GEOM" +repage "$OUT"
printf '%s (%s)\n' "$OUT" "$GEOM"
