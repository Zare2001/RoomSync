#!/usr/bin/env python3
"""Draw the icon PNGs from icon.svg (needs: pip install playwright pillow, and Chrome)."""
import io, os, sys
from pathlib import Path
from PIL import Image
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
SIZES = {"AppIcon60x60@2x.png": 120, "AppIcon60x60@3x.png": 180,
         "AppIcon76x76@2x~ipad.png": 152, "AppIcon83.5x83.5@2x~ipad.png": 167,
         "AppIcon-1024.png": 1024}
svg = (HERE / "icon.svg").read_text()
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"),
                          args=["--force-color-profile=srgb", "--no-sandbox"])
    pg = b.new_page(viewport={"width": 1024, "height": 1024}, device_scale_factor=2)
    pg.set_content(f"<style>body{{margin:0}}svg{{display:block}}</style>{svg}")
    big = Image.open(io.BytesIO(pg.screenshot())).convert("RGB")
    b.close()
for name, px in SIZES.items():
    im = big.resize((px, px), Image.LANCZOS, reducing_gap=None)
    im.info.clear()
    from PIL import PngImagePlugin
    info = PngImagePlugin.PngInfo()
    info.add(b"sRGB", b"\x00")
    im.save(HERE / name, "PNG", optimize=True, pnginfo=info)
    print(name, px)
