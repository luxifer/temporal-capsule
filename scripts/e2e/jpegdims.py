#!/usr/bin/env python3
"""Print the pixel dimensions of a JPEG file as "width height" (SOF0/SOF2 markers, no dependency)."""
import sys

# Start-Of-Frame markers (baseline SOF0, extended SOF1, progressive SOF2, ...; not DHT/JPG/DAC).
SOF_MARKERS = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}


def jpeg_dims(data):
    if len(data) < 4 or data[0] != 0xFF or data[1] != 0xD8:
        raise ValueError("not a JPEG file (missing SOI marker)")
    i, n = 2, len(data)
    while i < n:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker in (0xD9, 0xDA):  # EOI or start of scan: no SOF before the image data
            break
        if marker == 0x01 or 0xD0 <= marker <= 0xD8:  # standalone markers (TEM, RSTn, SOI)
            continue
        if i + 2 > n:
            break
        seglen = int.from_bytes(data[i:i + 2], "big")
        if seglen < 2 or i + seglen > n:
            raise ValueError("truncated JPEG segment")
        if marker in SOF_MARKERS:
            if seglen < 7:
                raise ValueError("invalid SOF segment")
            # Segment payload: precision (1 byte), height (2 bytes), width (2 bytes), components...
            height = int.from_bytes(data[i + 3:i + 5], "big")
            width = int.from_bytes(data[i + 5:i + 7], "big")
            return width, height
        i += seglen
    raise ValueError("no SOF0/SOF2 marker found")


def main():
    if len(sys.argv) != 2:
        print("usage: jpegdims.py <file.jpg>", file=sys.stderr)
        return 2
    with open(sys.argv[1], "rb") as fh:
        data = fh.read()
    try:
        width, height = jpeg_dims(data)
    except ValueError as exc:
        print("jpegdims: %s" % exc, file=sys.stderr)
        return 1
    print("%d %d" % (width, height))
    return 0


if __name__ == "__main__":
    sys.exit(main())
