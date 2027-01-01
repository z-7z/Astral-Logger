#!/usr/bin/env python3
"""Generates the launcher icon (white A on black, grey border) as PNGs.

The repository carries text only, so the icon is drawn at build time
with the standard library instead of committing a binary.
Usage: make-icon.py <res-dir>
"""
import os
import struct
import sys
import zlib

# 16x16 'A' glyph, '#' = white, '+' = grey edge.
GLYPH = [
    "................",
    ".......##.......",
    "......#++#......",
    ".....#....#.....",
    ".....#....#.....",
    "....#......#....",
    "....#......#....",
    "...##########...",
    "...#........#...",
    "..#..........#..",
    "..#..........#..",
    ".#............#.",
    ".#............#.",
    "#..............#",
    "................",
    "................",
]
SIZES = {"mipmap-mdpi": 48, "mipmap-hdpi": 72, "mipmap-xhdpi": 96,
         "mipmap-xxhdpi": 144, "mipmap-xxxhdpi": 192}


def png(size):
    rows = []
    for y in range(size):
        row = bytearray()
        gy = min(15, y * 16 // size)
        for x in range(size):
            gx = min(15, x * 16 // size)
            border = x < size // 24 or y < size // 24 or x >= size - size // 24 or y >= size - size // 24
            ch = GLYPH[gy][gx]
            if ch == "#":
                rgb = (244, 244, 244)
            elif ch == "+":
                rgb = (154, 154, 154)
            elif border:
                rgb = (46, 46, 46)
            else:
                rgb = (13, 13, 13)
            row += bytes(rgb)
        rows.append(b"\x00" + bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def main():
    res = sys.argv[1]
    for folder, size in SIZES.items():
        path = os.path.join(res, folder)
        os.makedirs(path, exist_ok=True)
        with open(os.path.join(path, "ic_launcher.png"), "wb") as fh:
            fh.write(png(size))


if __name__ == "__main__":
    main()
