#!/usr/bin/env python3
"""Astral Logger app icon, drawn mathematically (stdlib only).

Design: a black rounded tile, a bold white "A", a violet orbit ring
crossing it and a four-point star -- the Astral mark. Rendered with
signed-distance shapes and 3x3 supersampling, so every size from
16px favicon to 512px store art stays clean. Used for the Android
launcher mipmaps and the Windows .ico embedded in the exe files.
"""
import math
import struct
import zlib


def _seg(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    cx, cy = ax + t * dx, ay + t * dy
    return math.hypot(px - cx, py - cy)


def _lerp(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


def _sample(x, y):
    """RGBA at normalised coords x,y in [-1,1]."""
    # rounded tile
    qx, qy = abs(x) - 0.78, abs(y) - 0.78
    tile = math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - 0.20
    if tile > 0.012:
        return (0, 0, 0, 0)
    # background: near-black vertical gradient with a violet glow top-right
    t = (y + 1) / 2
    col = _lerp((26, 24, 34), (6, 6, 8), t)
    glow = max(0.0, 1.0 - math.hypot(x - 0.55, y + 0.6) / 1.15)
    col = _lerp(col, (88, 40, 140), glow * glow * 0.55)
    # orbit ring (rotated ellipse), behind the A
    ca, sa = math.cos(-0.32), math.sin(-0.32)
    rx, ry = x * ca - y * sa, x * sa + y * ca
    ring_r = math.hypot(rx / 0.80, ry / 0.30)
    if abs(ring_r - 1.0) < 0.045:
        col = _lerp((168, 85, 247), (217, 70, 239), (x + 1) / 2)
    # the A: two strokes + crossbar
    d = min(_seg(x, y, -0.40, 0.50, 0.0, -0.54),
            _seg(x, y, 0.0, -0.54, 0.40, 0.50))
    if d < 0.088:
        col = _lerp((255, 255, 255), (214, 214, 224), t)
    if _seg(x, y, -0.235, 0.16, 0.235, 0.16) < 0.052:
        col = _lerp((192, 132, 252), (232, 121, 249), (x + 1) / 2)
    # front arc of the orbit, crossing in front of the A legs
    if abs(ring_r - 1.0) < 0.045 and y > 0.22:
        col = _lerp((168, 85, 247), (217, 70, 239), (x + 1) / 2)
    # four-point star, top right (concave sparkle)
    sx, sy = abs(x - 0.52) / 0.17, abs(y + 0.52) / 0.17
    if sx ** 0.55 + sy ** 0.55 < 1.0:
        col = (255, 255, 255)
    # tile edge highlight
    if tile > -0.018:
        col = _lerp(col, (120, 116, 140), 0.65)
    alpha = 255 if tile < -0.004 else int(255 * max(0.0, (0.012 - tile) / 0.016))
    return (int(col[0]), int(col[1]), int(col[2]), alpha)


def rgba_rows(size):
    rows = []
    ss = 3 if size <= 256 else 2
    for py in range(size):
        row = bytearray()
        for px in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    x = ((px + (sx + 0.5) / ss) / size) * 2 - 1
                    y = ((py + (sy + 0.5) / ss) / size) * 2 - 1
                    r, g, b, a = _sample(x, y)
                    acc[0] += r * a; acc[1] += g * a; acc[2] += b * a; acc[3] += a
            n = ss * ss
            a = acc[3] / n
            if a > 0:
                row += bytes(tuple(min(255, int(acc[i] / acc[3])) for i in range(3)) + (int(a),))
            else:
                row += b"\x00\x00\x00\x00"
        rows.append(bytes(row))
    return rows


def png_bytes(size):
    raw = b"".join(b"\x00" + r for r in rgba_rows(size))

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def ico_bytes(sizes=(16, 24, 32, 48, 64, 128, 256)):
    images = [(s, png_bytes(s)) for s in sizes]
    header = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries, blobs = b"", b""
    for size, png in images:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0,
                               1, 32, len(png), offset)
        blobs += png
        offset += len(png)
    return header + entries + blobs


if __name__ == "__main__":
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == "--ico":
        with open(sys.argv[2], "wb") as fh:
            fh.write(ico_bytes())
    elif len(sys.argv) == 4 and sys.argv[1] == "--png":
        with open(sys.argv[3], "wb") as fh:
            fh.write(png_bytes(int(sys.argv[2])))
    else:
        raise SystemExit("usage: icon.py --ico out.ico | --png SIZE out.png")
