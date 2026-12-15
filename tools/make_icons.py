"""Render icons/icon{16,32,48,128}.png to match icons/icon.svg. Standard library only.

Usage: python tools/make_icons.py   (run from the extension folder)
"""
import os
import struct
import zlib

C1 = (0x7C, 0x9C, 0xFF)
C2 = (0xA7, 0x7C, 0xFF)
SS = 4  # supersampling per axis


def in_round_rect(x, y):
    # 128-unit design space: rect 4..124, radius 28
    lo, hi, r = 4.0, 124.0, 28.0
    if not (lo <= x <= hi and lo <= y <= hi):
        return False
    cx = min(max(x, lo + r), hi - r)
    cy = min(max(y, lo + r), hi - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def in_tri(x, y, x0):
    # Triangle (x0,36) (x0,92) (x0+38,64)
    if x < x0 or y < 36 or y > 92:
        return False
    half = 28.0 * (1 - (x - x0) / 38.0)
    return half >= 0 and abs(y - 64) <= half


def pixel(size, px, py):
    acc = [0.0, 0.0, 0.0, 0.0]
    for sy in range(SS):
        for sx in range(SS):
            x = (px + (sx + 0.5) / SS) * 128.0 / size
            y = (py + (sy + 0.5) / SS) * 128.0 / size
            if not in_round_rect(x, y):
                continue
            if in_tri(x, y, 26) or in_tri(x, y, 64):
                col = (255, 255, 255)
            else:
                t = (x + y) / 256.0
                col = tuple(C1[i] + (C2[i] - C1[i]) * t for i in range(3))
            acc[0] += col[0]; acc[1] += col[1]; acc[2] += col[2]; acc[3] += 1
    n = SS * SS
    if acc[3] == 0:
        return (0, 0, 0, 0)
    return (round(acc[0] / acc[3]), round(acc[1] / acc[3]), round(acc[2] / acc[3]), round(255 * acc[3] / n))


def png(size):
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        for x in range(size):
            rows.extend(pixel(size, x, y))

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(bytes(rows), 9)) + chunk(b'IEND', b'')


if __name__ == '__main__':
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')
    for s in (16, 32, 48, 128):
        with open(os.path.join(out, f'icon{s}.png'), 'wb') as f:
            f.write(png(s))
        print('wrote', s)
