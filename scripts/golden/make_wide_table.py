"""Generate src/srt/wideChars.ts from Python's unicodedata.

jsub.py counts a character as full width (1.0) when
unicodedata.east_asian_width(ch) is F, W or A, and as half width (0.5)
otherwise. This script writes those code points as sorted ranges so the
TypeScript port measures widths exactly like the Python prototype.

Usage: uv run python -I scripts/golden/make_wide_table.py src/srt/wideChars.ts
"""
import sys
import unicodedata

WIDE = ("F", "W", "A")


def wide_ranges():
    ranges, start = [], None
    for cp in range(0x110000):
        wide = unicodedata.east_asian_width(chr(cp)) in WIDE
        if wide and start is None:
            start = cp
        elif not wide and start is not None:
            ranges.append((start, cp - 1))
            start = None
    if start is not None:
        ranges.append((start, 0x10FFFF))
    return ranges


def main(out_path):
    ranges = wide_ranges()
    body = ",\n".join(f"  [0x{a:x}, 0x{b:x}]" for a, b in ranges)
    text = (
        "// 自動生成。手で直さないこと（scripts/golden/make_wide_table.py）\n"
        f"// Python {sys.version.split()[0]} の unicodedata（Unicode {unicodedata.unidata_version}）で\n"
        "// east_asian_width が F・W・A の文字。jsub.py の cw() が全角（1.0）と数える範囲。\n"
        "export const WIDE_RANGES: readonly (readonly [number, number])[] = [\n"
        f"{body},\n];\n"
    )
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"{len(ranges)} ranges -> {out_path}", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1])
