#!/usr/bin/env python3
"""Frame raw device captures into App Store / Google Play screenshots for SAOHLIN.

Usage:
  python3 scripts/store-screenshots.py <raw_dir> [out_dir]

<raw_dir> holds captures named <platform>_<NN>_<slug>.png, where platform is
iphone, ipad or android (e.g. iphone_01_chat.png). Each is placed on the
SAOHLIN backdrop with the Czech caption from CAPTIONS[slug] and written to
<out_dir>/<platform>/ at every size listed in SIZES.

Adapted from the Kaaya script: brand backdrop instead of a gradient, Michroma
title + Manrope line (both ship in node_modules and cover Czech diacritics),
long lines wrap and titles shrink to fit.
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent

SIZES = {
    "iphone": [(1206, 2622)],  # 6.3" (iPhone 16/17 Pro simulator; App Store's required medium Dynamic Island size)
    "ipad": [(2064, 2752)],  # 13" iPad, only if supportsTablet stays true
    "android": [(1080, 1920)],  # Play Store phone, 9:16
}

# slug -> (title in Michroma, upper case; line in Manrope). Drafts for Claudia.
CAPTIONS = {
    "chat": ("CLAUDIA AI", "Průvodkyně, která ti naslouchá"),
    "memory": ("PAMĚŤ", "Pamatuje si, co je pro tebe důležité"),
    "card": ("KARTA DNE", "Inspirace a sebepoznání na každý den"),
    "card-chat": ("VÝZNAM KARTY", "Co ti karta říká o tvé situaci"),
    "journal": ("DENÍK", "Místo pro tvé myšlenky a uvědomění"),
    "voice": ("HLASOVÉ ZPRÁVY", "Mluv místo psaní"),
    "privacy": ("SOUKROMÍ", "Data v EU, šifrovaná, bez reklam"),
    "about": ("O CLAUDIA AI", "Upřímně: jsi v rozhovoru s umělou inteligencí"),
    "membership": ("ČLENSTVÍ SAOHLIN", "Plný přístup ke CLAUDIA AI, deníku a kartám"),
}

BACKDROP = ROOT / "assets/brand/backdrop.png"
TITLE_FONT = ROOT / "node_modules/@expo-google-fonts/michroma/400Regular/Michroma_400Regular.ttf"
LINE_FONT = ROOT / "node_modules/@expo-google-fonts/manrope/500Medium/Manrope_500Medium.ttf"
TITLE_COLOR = (135, 89, 192)  # brandViolet #8759C0
LINE_COLOR = (63, 61, 68)  # text #3F3D44
SHADOW = (92, 53, 136, 70)  # violet shadow


def backdrop(w, h):
    """The app's backdrop, scaled to cover w x h and centre-cropped."""
    bg = Image.open(BACKDROP).convert("RGB")
    s = max(w / bg.width, h / bg.height)
    bg = bg.resize((round(bg.width * s), round(bg.height * s)), Image.LANCZOS)
    x, y = (bg.width - w) // 2, (bg.height - h) // 2
    return bg.crop((x, y, x + w, y + h))


def fitted(draw, text, path, size, max_w):
    """Largest font up to `size` that fits `text` on one line."""
    while size > 10:
        f = ImageFont.truetype(str(path), size)
        if draw.textlength(text, font=f) <= max_w:
            return f
        size -= 2
    return ImageFont.truetype(str(path), size)


def wrap(draw, text, f, max_w):
    lines, cur = [], ""
    for word in text.split():
        trial = f"{cur} {word}".strip()
        if draw.textlength(trial, font=f) <= max_w or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = word
    return lines + [cur] if cur else lines


def compose(shot, size, caption):
    w, h = size
    canvas = backdrop(w, h).convert("RGBA")
    draw = ImageDraw.Draw(canvas)
    text_w = int(w * 0.86)

    title, line = caption
    title_f = fitted(draw, title, TITLE_FONT, int(w * 0.068), text_w)
    line_f = ImageFont.truetype(str(LINE_FONT), int(w * 0.047))

    y = int(h * 0.055)
    tw = draw.textlength(title, font=title_f)
    draw.text(((w - tw) / 2, y), title, font=title_f, fill=TITLE_COLOR)
    y += int(title_f.size * 1.6)
    for part in wrap(draw, line, line_f, text_w):
        pw = draw.textlength(part, font=line_f)
        draw.text(((w - pw) / 2, y), part, font=line_f, fill=LINE_COLOR)
        y += int(line_f.size * 1.3)

    # screenshot below the caption, aspect kept
    top = y + int(h * 0.03)
    max_w, max_h = int(w * 0.84), h - top - int(h * 0.035)
    scale = min(max_w / shot.width, max_h / shot.height)
    sw, sh = int(shot.width * scale), int(shot.height * scale)
    shot = shot.resize((sw, sh), Image.LANCZOS)

    radius = int(sw * 0.08)
    mask = Image.new("L", (sw, sh), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, sw, sh), radius, fill=255)

    x = (w - sw) // 2
    shadow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        (x, top + 24, x + sw, top + sh + 24), radius, fill=SHADOW
    )
    canvas = Image.alpha_composite(canvas, shadow.filter(ImageFilter.GaussianBlur(int(w * 0.03))))
    # thin white rim so the light app UI separates from the light backdrop
    rim = int(w * 0.004)
    ImageDraw.Draw(canvas).rounded_rectangle(
        (x - rim, top - rim, x + sw + rim, top + sh + rim), radius + rim, fill=(255, 255, 255, 255)
    )
    canvas.paste(shot, (x, top), mask)
    return canvas.convert("RGB")  # App Store rejects alpha


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    raw = Path(sys.argv[1])
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "store-screenshots")
    for src in sorted(raw.glob("*.png")):
        platform, _, rest = src.stem.partition("_")
        if platform not in SIZES:
            continue
        slug = rest.split("_", 1)[-1]
        caption = CAPTIONS.get(slug, (slug.replace("-", " ").upper(), ""))
        shot = Image.open(src).convert("RGB")
        for size in SIZES[platform]:
            dest = out / platform / f"{rest}_{size[0]}x{size[1]}.png"
            dest.parent.mkdir(parents=True, exist_ok=True)
            compose(shot, size, caption).save(dest)
            print(dest)


if __name__ == "__main__":
    main()
