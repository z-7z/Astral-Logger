#!/usr/bin/env python3
"""Generates the Android launcher icon PNGs from the shared Astral mark
(apps/shared/icon.py). Usage: make-icon.py <res-dir>"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "shared"))
from icon import png_bytes  # noqa: E402

SIZES = {"mipmap-mdpi": 48, "mipmap-hdpi": 72, "mipmap-xhdpi": 96,
         "mipmap-xxhdpi": 144, "mipmap-xxxhdpi": 192}


def main():
    res = sys.argv[1]
    for folder, size in SIZES.items():
        path = os.path.join(res, folder)
        os.makedirs(path, exist_ok=True)
        with open(os.path.join(path, "ic_launcher.png"), "wb") as fh:
            fh.write(png_bytes(size))


if __name__ == "__main__":
    main()
