#!/usr/bin/env python3
"""
Builds Hipster (Slick Sammy — Samuel [Option A] & Samantha [Option C]) production character cutouts,
dual-persona hero composite, favicon.ico & application icon suite (.icns + PNGs), and GitHub repo/README
badges & verification seals (both PNG and embedded-base64 SVG matching NeckBeard and RainMaker).

Usage:
  uv run --with pillow python3 scripts/build-assets.py [--persona samuel|samantha] [--badge 1|2|3] [--seal 1|2] [--icon 1|2|3]
"""

import argparse
import base64
import io
import os
import shutil
import subprocess
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps, ImageChops

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
OPTS_DIR = ASSETS / "options"
ICONS_DIR = ASSETS / "icons"

PERSONA_SOURCES = {
    "samuel": ("Slick Sammy (Samuel — Cuffed Beanie & Handlebar)", OPTS_DIR / "hero-option-a-samuel-beanie.png"),
    "samantha": ("Slick Sammy (Samantha — Asymmetric Bob & Hex Frames)", OPTS_DIR / "hero-option-c-samantha-asymmetric.png"),
}


def load_mono_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    candidates = [
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/Library/Fonts/Courier New Bold.ttf" if bold else "/Library/Fonts/Courier New.ttf",
        "/System/Library/Fonts/Supplemental/Courier New Bold.ttf" if bold else "/System/Library/Fonts/Supplemental/Courier New.ttf",
    ]
    for c in candidates:
        if os.path.exists(c):
            try:
                idx = 1 if (bold and c.endswith(".ttc")) else 0
                return ImageFont.truetype(c, size=size, index=idx)
            except Exception:
                try:
                    return ImageFont.truetype(c, size=size)
                except Exception:
                    continue
    return ImageFont.load_default()


def extract_ink_and_sticker(src_path: Path, sticker_radius: int = 14) -> tuple[Image.Image, Image.Image, Image.Image]:
    """
    Takes a black-on-white character illustration and returns:
      1. clean_white_bg (RGBA): Pure black ink on crisp #FFFFFF background, cropped tightly to head + splatters
      2. transparent_ink (RGBA): Pure black ink on transparent background
      3. sticker_dark (RGBA): Die-cut white sticker border around the character head (like NeckBeard's seal.png & badge.png)
    """
    raw = Image.open(src_path).convert("L")
    lut = []
    for i in range(256):
        if i > 225:
            lut.append(255)
        elif i < 55:
            lut.append(0)
        else:
            val = int((i - 55) * 255 / (225 - 55))
            lut.append(max(0, min(255, val)))
    gray = raw.point(lut)
    inv = ImageOps.invert(gray)

    bbox = inv.point(lambda p: 255 if p > 25 else 0).getbbox()
    if bbox:
        pad = int(max(raw.size) * 0.04)
        x0 = max(0, bbox[0] - pad)
        y0 = max(0, bbox[1] - pad)
        x1 = min(raw.width, bbox[2] + pad)
        y1 = min(raw.height, bbox[3] + pad)
        gray = gray.crop((x0, y0, x1, y1))
        inv = inv.crop((x0, y0, x1, y1))

    w, h = gray.size
    side = int(max(w, h) * 1.12)
    sq_gray = Image.new("L", (side, side), 255)
    ox = (side - w) // 2
    oy = (side - h) // 2
    sq_gray.paste(gray, (ox, oy))
    sq_inv = ImageOps.invert(sq_gray)

    clean_white = Image.merge("RGBA", (sq_gray, sq_gray, sq_gray, Image.new("L", (side, side), 255)))

    zero = Image.new("L", (side, side), 0)
    transparent_ink = Image.merge("RGBA", (zero, zero, zero, sq_inv))

    binary_ink = sq_inv.point(lambda p: 255 if p > 32 else 0)
    closed = binary_ink.filter(ImageFilter.MaxFilter(size=15))
    flood = closed.copy()
    ImageDraw.floodfill(flood, (0, 0), 128)
    ImageDraw.floodfill(flood, (side - 1, 0), 128)
    ImageDraw.floodfill(flood, (0, side - 1), 128)
    ImageDraw.floodfill(flood, (side - 1, side - 1), 128)
    interior = flood.point(lambda p: 0 if p == 128 else 255)
    base_mask = ImageChops.lighter(binary_ink, interior)

    k = sticker_radius * 2 + 1
    sticker_mask = base_mask.filter(ImageFilter.MaxFilter(size=k))
    sticker_mask = sticker_mask.filter(ImageFilter.GaussianBlur(radius=1.8))
    sticker_mask = sticker_mask.point(lambda p: 255 if p > 90 else int(p * 2.5) if p > 20 else 0)

    white_layer = Image.new("RGBA", (side, side), (244, 247, 245, 0))
    white_layer.putalpha(sticker_mask)
    sticker_dark = Image.alpha_composite(white_layer, transparent_ink)

    return clean_white, transparent_ink, sticker_dark


def png_to_data_uri(img_or_path) -> str:
    if isinstance(img_or_path, (str, Path)):
        data = Path(img_or_path).read_bytes()
    else:
        buf = io.BytesIO()
        img_or_path.save(buf, format="PNG")
        data = buf.getvalue()
    return "data:image/png;base64," + base64.b64encode(data).decode("ascii")


def build_badge_png(sticker_img: Image.Image, style: int = 1) -> Image.Image:
    W, H = 912, 56
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if style == 1:
        bg_left = (11, 17, 14, 255)
        bg_right = (17, 27, 22, 255)
        border_col = (110, 231, 155, 220)
        divider_x = 228
        title = "HIPSTER"
        dot_col = (239, 68, 68, 255)
        segments = [
            ("✓ ", (34, 197, 94, 255)),
            ("OBVIOUS (<5S)", (34, 197, 94, 255)),
            (" · ", (120, 138, 128, 255)),
            ("5 STATES", (56, 189, 248, 255)),
            (" · ", (120, 138, 128, 255)),
            ("LIVE-VERIFIED", (245, 158, 11, 255)),
        ]
    elif style == 2:
        bg_left = (14, 15, 22, 255)
        bg_right = (20, 22, 32, 255)
        border_col = (56, 189, 248, 230)
        divider_x = 248
        title = "SLICK SAMMY"
        dot_col = (56, 189, 248, 255)
        segments = [
            ("✓ ", (34, 197, 94, 255)),
            ("0-CONFIG DX", (245, 158, 11, 255)),
            (" · ", (120, 138, 128, 255)),
            ("WCAG A11Y", (34, 197, 94, 255)),
            (" · ", (120, 138, 128, 255)),
            ("VM.SCRIPT + CDP", (56, 189, 248, 255)),
        ]
    else:
        W = 780
        img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)
        bg_left = (14, 16, 12, 255)
        bg_right = (22, 26, 18, 255)
        border_col = (245, 158, 11, 220)
        divider_x = 228
        title = "HIPSTER"
        dot_col = (34, 197, 94, 255)
        segments = [
            ("✓ ", (34, 197, 94, 255)),
            ("LIVE-GLASS VERIFIED", (56, 189, 248, 255)),
            ("  ·  ", (120, 138, 128, 255)),
            ("ZERO FRICTION", (245, 158, 11, 255)),
        ]

    draw.rounded_rectangle([1, 1, W - 2, H - 2], radius=12, fill=bg_right, outline=border_col, width=2)
    left_mask = Image.new("L", (W, H), 0)
    lm_draw = ImageDraw.Draw(left_mask)
    lm_draw.rounded_rectangle([2, 2, W - 3, H - 3], radius=11, fill=255)
    lm_draw.rectangle([divider_x, 0, W, H], fill=0)
    left_layer = Image.new("RGBA", (W, H), bg_left)
    img.paste(left_layer, (0, 0), left_mask)
    draw.line([(divider_x, 2), (divider_x, H - 3)], fill=border_col, width=2)

    head_h = 46
    head = sticker_img.resize((head_h, head_h), Image.Resampling.LANCZOS)
    img.alpha_composite(head, (12, (H - head_h) // 2))
    draw.ellipse([48, 37, 58, 47], fill=dot_col)

    font_title = load_mono_font(22, bold=True)
    font_seg = load_mono_font(20, bold=True)

    draw.text((70, 16), title, fill=(240, 246, 242, 255), font=font_title)

    cx = divider_x + 20
    for text, col in segments:
        draw.text((cx, 17), text, fill=col, font=font_seg)
        bbox = draw.textbbox((cx, 17), text, font=font_seg)
        cx = bbox[2]

    return img


def wrap_svg_with_png(png_img: Image.Image, width: int, height: int, title: str, aria: str) -> str:
    uri = png_to_data_uri(png_img)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" role="img" aria-label="{aria}">\n'
        f'  <title>{title}</title>\n'
        f'  <image href="{uri}" x="0" y="0" width="{width}" height="{height}"/>\n'
        f'</svg>\n'
    )


def build_seal_png(sticker_img: Image.Image, style: int = 1) -> Image.Image:
    W, H = 660, 316
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if style == 1:
        outer_border = (34, 197, 94, 255)
        inner_border = (245, 158, 11, 140)
        header_bg = (19, 34, 26, 255)
        header_col = (34, 197, 94, 255)
        header_text = "★   POLISHED & LIVE-VERIFIED WITH HIPSTER   ★"
        dot_col = (239, 68, 68, 255)
        headline = "SLICK-SAMMY LIVE-GLASS VERIFIED"
        checks = [
            "✓ 5-Second Hierarchy: primary state & action unmistakable",
            "✓ All 5 UI States: empty, loading, partial, populated, error",
            "✓ Zero Dead Truncation: 1-click inline ▸/▾ drawer expansion",
            "✓ Real Glass Proof: vm.Script + Headless CDP + CLI verified",
        ]
        pill_text = "VERIFIED: OBVIOUS   ·   POLISHED   ·   LIVE-GLASS"
        pill_col = (245, 158, 11, 255)
        footer_left = "hipster / slick-sammy"
        footer_right = "·  Rendered and proven on the real glass before shipping"
    else:
        outer_border = (56, 189, 248, 255)
        inner_border = (34, 197, 94, 140)
        header_bg = (14, 24, 34, 255)
        header_col = (56, 189, 248, 255)
        header_text = "★   SLICK SAMMY · 5-CHARACTER CREW UX/DX VERIFIER   ★"
        dot_col = (34, 197, 94, 255)
        headline = "BROWSER · MOBILE · DESKTOP · CLI PROVEN"
        checks = [
            "✓ Single-Owner Store: .hipster.json PreToolUse script guarded",
            "✓ Browser & Mobile CDP: 1440x900 + 390x844 touch & a11y proven",
            "✓ Zero-Config DX: 1-command 8-harness installer & human copy",
            "✓ Crew Signoff: [HIPSTER-VERIFIED] liveProofs recorded",
        ]
        pill_text = "LIVE-GLASS: 5 STATES   ·   WCAG A11Y   ·   0 JARGON"
        pill_col = (34, 197, 94, 255)
        footer_left = "openasocket/Hipster"
        footer_right = "·  Where NeckBeard guards the code, Sammy guards the glass"

    draw.rounded_rectangle([2, 2, W - 3, H - 3], radius=24, fill=(10, 15, 12, 255), outline=outer_border, width=3)
    draw.rounded_rectangle([8, 8, W - 9, H - 9], radius=20, fill=(13, 19, 16, 255), outline=inner_border, width=1)

    draw.rounded_rectangle([14, 14, W - 15, 56], radius=14, fill=header_bg)
    f_header = load_mono_font(16, bold=True)
    f_head = load_mono_font(19, bold=True)
    f_check = load_mono_font(12, bold=False)
    f_pill = load_mono_font(13, bold=True)
    f_foot_b = load_mono_font(13, bold=True)
    f_foot = load_mono_font(12, bold=False)

    draw.text((24, 26), header_text, fill=header_col, font=f_header)
    draw.ellipse([W - 48, 25, W - 28, 45], fill=dot_col)

    char_size = 160
    char_resized = sticker_img.resize((char_size, char_size), Image.Resampling.LANCZOS)
    img.alpha_composite(char_resized, (16, 74))

    rx = 184
    draw.text((rx, 72), headline, fill=(240, 246, 242, 255), font=f_head)

    cy = 106
    for line in checks:
        draw.text((rx, cy), line[:1], fill=outer_border, font=f_check)
        draw.text((rx + 14, cy), line[1:], fill=(196, 212, 202, 255), font=f_check)
        cy += 25

    pill_box = [rx, 212, W - 24, 250]
    draw.rounded_rectangle(pill_box, radius=10, fill=(22, 24, 15, 255), outline=pill_col, width=2)
    draw.text((rx + 14, 224), pill_text, fill=pill_col, font=f_pill)

    draw.line([(24, 270), (W - 24, 270)], fill=(34, 197, 94, 90), width=1)
    draw.text((24, 283), footer_left, fill=(56, 189, 248, 255), font=f_foot_b)
    fb = draw.textbbox((24, 283), footer_left, font=f_foot_b)
    draw.text((fb[2] + 8, 284), footer_right, fill=(138, 154, 144, 255), font=f_foot)

    return img


def build_app_icon(clean_white: Image.Image, sticker_dark: Image.Image, style: int = 1, size: int = 1024) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    pad = int(size * 0.04)
    rad = int(size * 0.22)
    bw = max(4, int(size * 0.028))

    if style == 1:
        draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=(11, 17, 14, 255), outline=(34, 197, 94, 255), width=bw)
        inner_pad = int(size * 0.08)
        char_sz = size - inner_pad * 2
        ch = sticker_dark.resize((char_sz, char_sz), Image.Resampling.LANCZOS)
        img.alpha_composite(ch, (inner_pad, inner_pad))
        dot_r = int(size * 0.075)
        cx, cy = int(size * 0.80), int(size * 0.80)
        draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=(239, 68, 68, 255), outline=(11, 17, 14, 255), width=max(2, bw // 2))
    elif style == 2:
        mask = Image.new("L", (size, size), 0)
        mdraw = ImageDraw.Draw(mask)
        mdraw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=255)
        cw = clean_white.resize((size, size), Image.Resampling.LANCZOS)
        img.paste(cw, (0, 0), mask)
        draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, outline=(17, 24, 20, 255), width=bw)
    else:
        draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=(13, 16, 22, 255), outline=(56, 189, 248, 255), width=bw)
        p2 = pad + int(size * 0.035)
        draw.rounded_rectangle([p2, p2, size - p2, size - p2], radius=int(rad * 0.88), outline=(245, 158, 11, 190), width=max(2, bw // 2))
        inner_pad = int(size * 0.09)
        char_sz = size - inner_pad * 2
        ch = sticker_dark.resize((char_sz, char_sz), Image.Resampling.LANCZOS)
        img.alpha_composite(ch, (inner_pad, inner_pad))
        dot_r = int(size * 0.075)
        cx, cy = int(size * 0.80), int(size * 0.80)
        draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=(245, 158, 11, 255), outline=(13, 16, 22, 255), width=max(2, bw // 2))

    return img


def build_dual_hero_png(samuel_white: Image.Image, samantha_white: Image.Image) -> Image.Image:
    """
    Builds a crisp white-background side-by-side character hero banner featuring
    Samuel (Option A) and Samantha (Option C) with zero background clutter.
    """
    h_size = 520
    gap = 40
    W = h_size * 2 + gap
    H = h_size
    dual = Image.new("RGBA", (W, H), (255, 255, 255, 255))
    s_left = samuel_white.resize((h_size, h_size), Image.Resampling.LANCZOS)
    s_right = samantha_white.resize((h_size, h_size), Image.Resampling.LANCZOS)
    dual.alpha_composite(s_left, (0, 0))
    dual.alpha_composite(s_right, (h_size + gap, 0))
    return dual


def export_icon_suite(master_icon: Image.Image, out_dir: Path, root_favicon_path: Path):
    out_dir.mkdir(parents=True, exist_ok=True)
    sizes = [16, 32, 48, 64, 128, 180, 192, 256, 512, 1024]
    resized = {}
    for s in sizes:
        im = master_icon.resize((s, s), Image.Resampling.LANCZOS)
        resized[s] = im

    resized[16].save(out_dir / "favicon-16x16.png")
    resized[32].save(out_dir / "favicon-32x32.png")
    resized[48].save(out_dir / "favicon-48x48.png")
    resized[180].save(out_dir / "apple-touch-icon.png")
    resized[192].save(out_dir / "icon-192.png")
    resized[512].save(out_dir / "icon-512.png")
    resized[1024].save(out_dir / "icon-1024.png")

    master_icon.save(
        root_favicon_path,
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
    )
    master_icon.save(
        ASSETS / "favicon.ico",
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
    )

    iconset_dir = out_dir / "hipster.iconset"
    iconset_dir.mkdir(parents=True, exist_ok=True)
    icns_map = {
        "icon_16x16.png": 16,
        "icon_16x16@2x.png": 32,
        "icon_32x32.png": 32,
        "icon_32x32@2x.png": 64,
        "icon_128x128.png": 128,
        "icon_128x128@2x.png": 256,
        "icon_256x256.png": 256,
        "icon_256x256@2x.png": 512,
        "icon_512x512.png": 512,
        "icon_512x512@2x.png": 1024,
    }
    for fname, sz in icns_map.items():
        resized[sz].save(iconset_dir / fname)
    try:
        subprocess.run(
            ["/usr/bin/iconutil", "-c", "icns", str(iconset_dir), "-o", str(out_dir / "hipster.icns")],
            check=True,
            capture_output=True,
        )
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--persona", choices=["samuel", "samantha"], default="samuel", help="Active persona to promote to default assets/hero.png & favicon.ico")
    parser.add_argument("--badge", type=int, choices=[1, 2, 3], default=1, help="Badge style to promote to assets/badge.{png,svg}")
    parser.add_argument("--seal", type=int, choices=[1, 2], default=1, help="Seal style to promote to assets/seal.{png,svg}")
    parser.add_argument("--icon", type=int, choices=[1, 2, 3], default=1, help="Icon style to promote to favicon.ico & assets/icons/")
    args = parser.parse_args()

    ASSETS.mkdir(parents=True, exist_ok=True)
    OPTS_DIR.mkdir(parents=True, exist_ok=True)
    ICONS_DIR.mkdir(parents=True, exist_ok=True)

    personas = {}
    for p_name, (label, path) in PERSONA_SOURCES.items():
        if not path.exists():
            raise SystemExit(f"Missing character portrait for {p_name}: {path}")
        clean_white, transparent_ink, sticker_dark = extract_ink_and_sticker(path)
        personas[p_name] = (label, clean_white, transparent_ink, sticker_dark)

        # Save dedicated per-persona assets in assets/ so /hipster persona samuel|samantha can switch instantly
        clean_white.save(ASSETS / f"hero-{p_name}.png")
        clean_white.save(ASSETS / f"logo-{p_name}.png")
        sticker_dark.save(ASSETS / f"logo-{p_name}-dark.png")

        b_png = build_badge_png(sticker_dark, style=args.badge)
        b_png.save(ASSETS / f"badge-{p_name}.png")
        svg_w = 390 if args.badge == 3 else 456
        (ASSETS / f"badge-{p_name}.svg").write_text(
            wrap_svg_with_png(
                b_png,
                svg_w,
                28,
                "Hipster Verified — Obvious (<5s) · Polished (5 States) · Live-Verified",
                "Hipster Verified: Obvious, Polished, Live-Verified",
            ),
            encoding="utf-8",
        )

        s_png = build_seal_png(sticker_dark, style=args.seal)
        s_png.save(ASSETS / f"seal-{p_name}.png")
        (ASSETS / f"seal-{p_name}.svg").write_text(
            wrap_svg_with_png(
                s_png,
                380,
                182,
                "Polished & Live-Verified with Hipster — Slick Sammy Verified",
                "Polished and Live-Verified with Hipster: Obvious, Polished, Live-Verified",
            ),
            encoding="utf-8",
        )

        p_icon = build_app_icon(clean_white, sticker_dark, style=args.icon, size=1024)
        p_icon.save(ICONS_DIR / f"icon-{p_name}-1024.png")
        p_icon.save(
            ICONS_DIR / f"favicon-{p_name}.ico",
            format="ICO",
            sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
        )

    # Build dual-persona hero composite (Samuel + Samantha side-by-side)
    dual_hero = build_dual_hero_png(personas["samuel"][1], personas["samantha"][1])
    dual_hero.save(ASSETS / "hero-dual.png")

    # Promote active persona to default assets/hero.png, logo.png, badge.{png,svg}, seal.{png,svg}, and favicon.ico
    active = args.persona
    shutil.copyfile(ASSETS / f"hero-{active}.png", ASSETS / "hero.png")
    shutil.copyfile(ASSETS / f"logo-{active}.png", ASSETS / "logo.png")
    shutil.copyfile(ASSETS / f"logo-{active}-dark.png", ASSETS / "logo-dark.png")
    shutil.copyfile(ASSETS / f"badge-{active}.png", ASSETS / "badge.png")
    shutil.copyfile(ASSETS / f"badge-{active}.svg", ASSETS / "badge.svg")
    shutil.copyfile(ASSETS / f"seal-{active}.png", ASSETS / "seal.png")
    shutil.copyfile(ASSETS / f"seal-{active}.svg", ASSETS / "seal.svg")

    _, act_white, _, act_sticker = personas[active]
    master_icon = build_app_icon(act_white, act_sticker, style=args.icon, size=1024)
    export_icon_suite(master_icon, ICONS_DIR, ROOT / "favicon.ico")
    print(f"Built Samuel (A) & Samantha (C) assets and promoted active persona='{active}', badge={args.badge}, seal={args.seal}, icon={args.icon}")


if __name__ == "__main__":
    main()
