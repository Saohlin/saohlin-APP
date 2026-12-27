#!/usr/bin/env python3
"""Build App Store promotional artwork and the Google Play feature graphic for SAOHLIN.

Usage:
  python3 scripts/store-header.py [raw_dir] [out_dir]

Uses the iPhone captures in raw_dir (default store-screenshots/raw) and writes
store-screenshots/header/. The composition is centred so the icon, wordmark and
middle phone stay visible when the artwork is cropped for other orientations.

Adapted from the Kaaya script: SAOHLIN backdrop, the brand wordmark tinted
violet (as on the launch screen) and a Czech tagline in Manrope.
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent

SIZES = {
    "appstore_header_5244x2950.png": (5244, 2950),
    "appstore_header_3840x1646.png": (3840, 1646),
    "play_feature_graphic_1024x500.png": (1024, 500),
}
TAGLINE = "Osobní rozvoj s CLAUDIA AI"
# left to right; the middle one is the largest
PHONES = ["card", "chat", "card-chat"]  # 3 or 5 slugs; the middle one is the largest

BACKDROP = ROOT / "assets/brand/backdrop.png"
WORDMARK = ROOT / "assets/brand/wordmark-saohlin.png"
ICON = ROOT / "assets/icon.png"
LINE_FONT = ROOT / "node_modules/@expo-google-fonts/manrope/500Medium/Manrope_500Medium.ttf"
VIOLET = (135, 89, 192)  # brandViolet #8759C0
LINE_COLOR = (63, 61, 68)
BEZEL = (26, 23, 32, 255)  # textStrong #1A1720
SHADOW = (92, 53, 136, 90)


def backdrop(w, h):
    bg = Image.open(BACKDROP).convert("RGB")
    s = max(w / bg.width, h / bg.height)
    bg = bg.resize((round(bg.width * s), round(bg.height * s)), Image.LANCZOS)
    x, y = (bg.width - w) // 2, (bg.height - h) // 2
    return bg.crop((x, y, x + w, y + h))


def rounded(img, radius):
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, *img.size), radius, fill=255)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out


def tinted_wordmark(height):
    wm = Image.open(WORDMARK).convert("RGBA")
    wm = wm.resize((round(wm.width * height / wm.height), height), Image.LANCZOS)
    solid = Image.new("RGBA", wm.size, (*VIOLET, 255))
    solid.putalpha(wm.split()[-1])
    return solid


def paste_with_shadow(canvas, img, x, y, blur):
    shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    sil = Image.new("RGBA", img.size, SHADOW)
    shadow.paste(sil, (x, y + blur // 2), img.split()[-1])
    canvas.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(blur)))
    canvas.alpha_composite(img, (x, y))


def compose(w, h, shots):
    canvas = backdrop(w, h).convert("RGBA")
    unit = min(w / 2.33, h)  # size everything off the central 2.33:1 band

    # title row: icon + wordmark, centred
    icon_s = int(unit * 0.13)
    wm = tinted_wordmark(int(icon_s * 0.42))
    gap = int(icon_s * 0.3)
    row_w = icon_s + gap + wm.width
    top = int(h * 0.08)
    icon = rounded(Image.open(ICON).convert("RGB").resize((icon_s, icon_s), Image.LANCZOS), int(icon_s * 0.22))
    x0 = int((w - row_w) / 2)
    paste_with_shadow(canvas, icon, x0, top, max(4, icon_s // 12))
    canvas.alpha_composite(wm, (x0 + icon_s + gap, top + (icon_s - wm.height) // 2))

    draw = ImageDraw.Draw(canvas)
    tag_f = ImageFont.truetype(str(LINE_FONT), int(unit * 0.045))
    tw = draw.textlength(TAGLINE, font=tag_f)
    ty = top + icon_s + int(unit * 0.035)
    draw.text(((w - tw) / 2, ty), TAGLINE, font=tag_f, fill=LINE_COLOR)

    # phones fanned out, bleeding off the bottom edge
    phones_top = ty + int(unit * 0.11)
    big_h = int((h - phones_top) * 1.35)
    if len(shots) == 5:
        order = [(0, 0.78, -2.2), (1, 0.88, -1.1), (2, 1.0, 0), (3, 0.88, 1.1), (4, 0.78, 2.2)]
    else:  # three phones
        order = [(0, 0.88, -1.15), (1, 1.0, 0), (2, 0.88, 1.15)]
    for idx, scale, slot in sorted(order, key=lambda o: o[1]):
        shot = shots[idx]
        ph = int(big_h * scale)
        pw = int(ph * shot.width / shot.height)
        img = rounded(shot.resize((pw, ph), Image.LANCZOS), int(pw * 0.11))
        border = int(pw * 0.025)
        framed = Image.new("RGBA", (pw + 2 * border, ph + 2 * border), (0, 0, 0, 0))
        ImageDraw.Draw(framed).rounded_rectangle((0, 0, *framed.size), int(pw * 0.11) + border, fill=BEZEL)
        framed.alpha_composite(img, (border, border))
        cx = w / 2 + slot * big_h * 0.43 * (shot.width / shot.height) * 1.05
        y = phones_top + int((big_h - ph) * 0.35)
        paste_with_shadow(canvas, framed, int(cx - framed.width / 2), y, max(6, pw // 10))
    return canvas.convert("RGB")


def main():
    raw = Path(sys.argv[1] if len(sys.argv) > 1 else "store-screenshots/raw")
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "store-screenshots/header")
    out.mkdir(parents=True, exist_ok=True)
    shots = [Image.open(next(raw.glob(f"iphone_*_{n}.png"))).convert("RGB") for n in PHONES]
    for name, (w, h) in SIZES.items():
        compose(w, h, shots).save(out / name)
        print(out / name)
    # Play Store icon, 512 x 512
    Image.open(ICON).convert("RGB").resize((512, 512), Image.LANCZOS).save(out / "play_icon_512.png")
    print(out / "play_icon_512.png")


if __name__ == "__main__":
    main()
