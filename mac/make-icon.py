#!/usr/bin/env python3
"""Draw RoomSync.icns from the iPhone icon: Apple's rounded square with a margin and a soft shadow (needs: pip install pillow)."""
from math import cos, pi, sin
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
S, BOX, R, UP = 1024, 824, 186, 4  # canvas, icon, corner radius, oversampling
art = Image.open(HERE.parent / "iphone/Icons/AppIcon-1024.png").convert("RGB").resize((BOX, BOX), Image.LANCZOS)


def corner(size, box, r):
    """A superellipse-like corner, closer to Apple's shape than a circle."""
    n, m = size * UP, Image.new("L", (size * UP, size * UP), 0)
    o, b, k, pts = (n - box * UP) / 2, box * UP, r * UP * 1.22, []
    for cx, cy, sx, sy, rev in ((b, 0, -1, 1, 1), (b, b, -1, -1, 0), (0, b, 1, -1, 1), (0, 0, 1, 1, 0)):
        arc = []
        for i in range(65):
            t = i / 64
            u, v = cos(t * pi / 2) ** (2 / 2.6), sin(t * pi / 2) ** (2 / 2.6)
            arc.append((o + cx + sx * k * (1 - u), o + cy + sy * k * (1 - v)))
        pts += arc[::-1] if rev else arc
    ImageDraw.Draw(m).polygon(pts, fill=255)
    return m.resize((size, size), Image.LANCZOS)


mask = corner(S, BOX, R)
icon = Image.new("RGBA", (S, S), (0, 0, 0, 0))
shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
shadow.putalpha(mask.point(lambda v: int(v * 0.32)))
icon.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(14)), (0, 12))
face = Image.new("RGBA", (S, S), (0, 0, 0, 0))
face.paste(art, ((S - BOX) // 2,) * 2)
face.putalpha(mask)
icon.alpha_composite(face)
icon.save(HERE / "RoomSync.icns", sizes=[(s, s) for s in (16, 32, 64, 128, 256, 512, 1024)])
