#!/usr/bin/env bash
# Rebuilds src/styles/fonts/BeVietnamPro-*.woff2: one file per weight holding
# Basic Latin, Latin-1, Latin Extended-A and every Vietnamese letter and tone
# mark (Google's split puts đ ă ơ ư ĩ ũ in a latin-ext file that next/font
# never preloaded, so they arrived late and swapped). Unhinted, like Google's
# web fonts. Source: github.com/google/fonts ofl/bevietnampro (OFL, see OFL.txt).
# Needs only Docker; run from anywhere.
set -euo pipefail
out="$(cd "$(dirname "$0")/.." && pwd)/src/styles/fonts"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for w in Regular Medium Bold Black; do
  curl -fsSL -o "$work/BeVietnamPro-$w.ttf" "https://github.com/google/fonts/raw/main/ofl/bevietnampro/BeVietnamPro-$w.ttf"
done
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$work":/w -v "$out":/out -w /w python:3.13-slim sh -c '
set -e
pip install -q --user fonttools brotli >/dev/null 2>&1
export PATH=$HOME/.local/bin:$PATH
VI="U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303,U+0309,U+0323,U+1EA0-1EF9,U+20AB"
COMMON="U+0000-00FF,U+0100-017F,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"
for w in Regular Medium Bold Black; do
  pyftsubset BeVietnamPro-$w.ttf --unicodes="$COMMON,$VI" --layout-features="*" --no-hinting --flavor=woff2 --output-file=/out/BeVietnamPro-$w.woff2
done'
ls -l "$out"/*.woff2
