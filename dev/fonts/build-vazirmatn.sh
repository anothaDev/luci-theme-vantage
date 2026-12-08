#!/usr/bin/env bash
# Build the theme's Persian/Arabic text font from Vazirmatn's release.
#
#   dev/fonts/build-vazirmatn.sh <vazirmatn-v33.003.zip>
#
# The zip is the release asset of
# https://github.com/rastikerdar/vazirmatn/releases/tag/v33.003 (checked by
# SHA-256 below; SIL Open Font License 1.1, no reserved font name). Out of
# its upright variable font this writes, next to the stylesheet,
#
#   fonts/vazirmatn-arabic.woff2   the Arabic script (Persian and Arabic
#                                  letters, their marks, the Arabic-Indic and
#                                  Persian digits), the Arabic presentation
#                                  forms the font has, the ZWNJ/ZWJ pair and
#                                  the punctuation and signs a Persian page
#                                  uses, fetched by a browser only for a
#                                  right-to-left page that shows one of them
#   fonts/OFL-vazirmatn.txt        the font's licence, as released
#
# with weights 400 to 700. Latin text and numbers keep the system's fonts:
# the stylesheet names Vazirmatn only where a page's language is
# right-to-left, and its unicode-range leaves every other script to the
# fallback the theme already uses. No layout feature stays, so nothing
# shapes a page that the browser would not: Arabic shaping is the
# browser's own. The ranges below are the stylesheet's unicode-range,
# and exactly what the font has of them: a code point it lacks fails the
# build. tests/fonts.test.js holds the two together and pins the file's
# hash. Nothing is put in place before both files are made.
#
# Needs fonttools with brotli (pyftsubset, fonttools varLib.instancer) and
# unzip. Written with fonttools 4.69.1, the version dev/fonts/build.sh also
# pins: another version may compress the same glyphs to other bytes, and
# then the pinned hash changes with it.
set -euo pipefail

zip=${1:?usage: dev/fonts/build-vazirmatn.sh <vazirmatn-v33.003.zip>}
want=0a9afd41967e6f57096a56a181a23f81a2b999b62f1f2a4e4b26736580854fdb

arabic='U+060C-060D, U+0610-0612, U+0615, U+061B, U+061F, U+0621-063A, U+063D, U+0640-0658, U+065A-065B, U+0660-0671, U+0674, U+0679, U+067C, U+067E, U+0681, U+0685-0686, U+0688-0689, U+0691, U+0693, U+0695-0696, U+0698, U+069A, U+06A0-06A1, U+06A4, U+06A9-06AD, U+06AF, U+06B5, U+06BA, U+06BC-06BE, U+06C0-06C3, U+06C6-06D0, U+06D2-06D5, U+06DC-06DE, U+06E9, U+06F0-06F9, U+0762-0763, U+200C-200F, U+2010-2015, U+2017-201E, U+2020-2022, U+2025-2027, U+2030, U+2032-2033, U+2039-203A, U+2044, U+2116, U+2212, U+25CC, U+FD3E-FD3F, U+FDF2, U+FDFC, U+FB50-FB51, U+FB56-FB59, U+FB66-FB6D, U+FB7A-FB7D, U+FB88-FB95, U+FB9E-FB9F, U+FBA5, U+FBA7-FBB1, U+FBBF-FBC0, U+FBD3-FBDC, U+FBDE-FBDF, U+FBE2-FBE3, U+FBE8-FBE9, U+FBFC-FBFF, U+FE70-FE74, U+FE76-FEFC'

here=$(cd "$(dirname "$0")" && pwd)
out=$(cd "$here/../.." && pwd)/luci-theme-vantage/htdocs/luci-static/vantage/fonts

got=$(sha256sum < "$zip" | cut -d' ' -f1)
[ "$got" = "$want" ] || { echo "build-vazirmatn.sh: $zip is not vazirmatn-v33.003.zip (sha256 $got)" >&2; exit 1; }

work=$(mktemp -d -p "${TMPDIR:-/tmp}" vantage-font.XXXXXX)
trap 'rm -f -- "$work/Vazirmatn[wght].ttf" "$work/var.ttf" "$work/OFL.txt" "$work/vazirmatn-arabic.woff2"; rmdir -- "$work"' EXIT
unzip -q -j "$zip" 'fonts/variable/Vazirmatn\[wght\].ttf' OFL.txt -d "$work"
fonttools varLib.instancer -q --no-recalc-timestamp "$work/Vazirmatn[wght].ttf" wght=400:700 -o "$work/var.ttf"
pyftsubset "$work/var.ttf" --unicodes="${arabic// /}" --no-ignore-missing-unicodes \
	--layout-features='' --name-IDs=0,1,2,3,4,5,6,7,13,14 --no-hinting \
	--no-recalc-timestamp --flavor=woff2 --output-file="$work/vazirmatn-arabic.woff2"
cp "$work/vazirmatn-arabic.woff2" "$out/vazirmatn-arabic.woff2"
cp "$work/OFL.txt" "$out/OFL-vazirmatn.txt"
