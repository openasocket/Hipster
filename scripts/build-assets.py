#!/usr/bin/env python3
"""
Builds Hipster (Slick Sammy — Samuel [Option A] & Samantha [Option C]) multi-theme production assets:
  - Gallery Daylight (Warm Editorial Light — default) & Studio Espresso (Warm Vinyl Dark) badges and seals
  - Character cutouts (clean white & die-cut sticker), dual-persona hero composite,
  - Multi-size favicon.ico & macOS .icns application icon suite (Warm Editorial Coin default + Dark & Craft options).

Usage:
  uv run --with pillow python3 scripts/build-assets.py [--persona samuel|samantha] [--icon 1|2|3]
"""

import argparse
import base64
import io
import os
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape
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
        # macOS
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/Library/Fonts/Courier New Bold.ttf" if bold else "/Library/Fonts/Courier New.ttf",
        "/System/Library/Fonts/Supplemental/Courier New Bold.ttf" if bold else "/System/Library/Fonts/Supplemental/Courier New.ttf",
        # Linux
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        "/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf" if bold else "/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf",
        "/usr/share/fonts/TTF/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
        # Windows
        "C:/Windows/Fonts/consolab.ttf" if bold else "C:/Windows/Fonts/consola.ttf",
        "C:/Windows/Fonts/courbd.ttf" if bold else "C:/Windows/Fonts/cour.ttf",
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

    white_layer = Image.new("RGBA", (side, side), (250, 246, 238, 0))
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


def build_badge_png(sticker_img: Image.Image, theme: str = "gallery") -> Image.Image:
    """
    Renders a crisp 2x Retina (912x56 -> displays at 456x28) GitHub README badge PNG.
      - 'gallery' (default): Gallery Daylight — Warm Editorial Alabaster/Cream (#FAF6EE / #F2ECE1), Espresso Ink, Terracotta, Cobalt, Sage
      - 'espresso': Studio Espresso — Warm Vinyl Dark (#1B1613 / #241E1A), Parchment Ink, Sage, Sky Cobalt, Warm Amber
      - 'bauhaus': Bauhaus AAA — Pure White & Heavy Black Border (#FFFFFF), Ultramarine, Vermilion, Forest
    """
    W, H = 912, 56
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    divider_x = 228
    title = "HIPSTER"

    if theme == "gallery":
        bg_left = (242, 235, 223, 255)     # Warm editorial stone
        bg_right = (250, 246, 238, 255)    # Gallery alabaster cream
        border_col = (28, 25, 23, 235)     # Espresso ink border
        title_col = (28, 25, 23, 255)
        dot_col = (200, 75, 49, 255)       # Terracotta craft dot
        segments = [
            ("✓ ", (31, 122, 83, 255)),
            ("OBVIOUS (<5S)", (31, 122, 83, 255)),
            (" · ", (140, 128, 114, 255)),
            ("5 STATES", (29, 78, 216, 255)),
            (" · ", (140, 128, 114, 255)),
            ("LIVE-VERIFIED", (200, 75, 49, 255)),
        ]
    elif theme == "espresso":
        bg_left = (24, 20, 18, 255)        # Studio espresso dark
        bg_right = (34, 29, 26, 255)       # Warm vinyl charcoal
        border_col = (217, 119, 6, 225)    # Warm amber border
        title_col = (245, 239, 230, 255)
        dot_col = (249, 115, 22, 255)
        segments = [
            ("✓ ", (52, 211, 153, 255)),
            ("OBVIOUS (<5S)", (52, 211, 153, 255)),
            (" · ", (148, 136, 124, 255)),
            ("5 STATES", (96, 165, 250, 255)),
            (" · ", (148, 136, 124, 255)),
            ("LIVE-VERIFIED", (251, 191, 36, 255)),
        ]
    else:
        bg_left = (245, 245, 242, 255)
        bg_right = (255, 255, 255, 255)
        border_col = (17, 17, 17, 255)
        title_col = (17, 17, 17, 255)
        dot_col = (217, 43, 43, 255)
        segments = [
            ("✓ ", (17, 94, 58, 255)),
            ("OBVIOUS (<5S)", (17, 94, 58, 255)),
            (" · ", (110, 110, 110, 255)),
            ("5 STATES", (0, 56, 168, 255)),
            (" · ", (110, 110, 110, 255)),
            ("LIVE-VERIFIED", (185, 28, 28, 255)),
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

    draw.text((70, 16), title, fill=title_col, font=font_title)

    cx = divider_x + 20
    for text, col in segments:
        draw.text((cx, 17), text, fill=col, font=font_seg)
        bbox = draw.textbbox((cx, 17), text, font=font_seg)
        cx = bbox[2]

    return img


def escape_xml_text(s: str) -> str:
    return xml_escape(str(s))


def escape_xml_attr(s: str) -> str:
    return xml_escape(str(s), {'"': "&quot;", "'": "&apos;"})


def format_xml_comment(text: str) -> str:
    body = str(text)
    if "--" in body or body.endswith("-"):
        raise ValueError("XML comments must not contain '--' or end with '-'")
    return f"<!-- {body} -->"


def wrap_svg_with_png(png_img: Image.Image, width: int, height: int, title: str, aria: str) -> str:
    uri = escape_xml_attr(png_to_data_uri(png_img))
    safe_title = escape_xml_text(title)
    safe_aria = escape_xml_attr(aria)
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" role="img" aria-label="{safe_aria}">\n'
        f'  <title>{safe_title}</title>\n'
        f'  <image href="{uri}" x="0" y="0" width="{width}" height="{height}"/>\n'
        f'</svg>\n'
    )
    ET.fromstring(svg)
    return svg


def build_seal_png(sticker_img: Image.Image, theme: str = "gallery") -> Image.Image:
    """
    Renders a crisp 2x Retina (660x316 -> displays at 380x182 in SVG) verification seal card.
      - 'gallery' (default): Gallery Daylight — Warm Editorial Cream card, Espresso Ink, Terracotta & Cobalt accents
      - 'espresso': Studio Espresso — Warm Vinyl Dark card, Parchment Ink, Amber & Sage accents
    """
    W, H = 660, 316
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    header_text = "★   POLISHED & LIVE-VERIFIED WITH HIPSTER   ★"
    headline = "SLICK-SAMMY LIVE-GLASS VERIFIED"
    checks = [
        "✓ 5-Second Hierarchy: primary state & action unmistakable",
        "✓ All 5 UI States: empty, loading, partial, populated, error",
        "✓ Multi-Theme & A11y: Gallery, Espresso, Bauhaus & Matcha",
        "✓ Real Glass Proof: vm.Script + Headless CDP + CLI verified",
    ]
    pill_text = "VERIFIED: OBVIOUS   ·   POLISHED   ·   LIVE-GLASS"
    footer_left = "hipster / slick-sammy"
    footer_right = "·  Rendered and proven across themes before shipping"

    if theme == "gallery":
        card_outer_bg = (250, 246, 238, 255)   # Warm Alabaster
        card_inner_bg = (244, 239, 229, 255)   # Editorial Cream
        outer_border = (28, 25, 23, 255)       # Espresso Ink
        inner_border = (200, 75, 49, 150)      # Terracotta inner line
        header_bg = (232, 224, 210, 255)       # Warm Stone header
        header_col = (28, 25, 23, 255)
        dot_col = (200, 75, 49, 255)           # Terracotta dot
        head_col = (28, 25, 23, 255)
        check_mark_col = (31, 122, 83, 255)    # Botanical Sage
        check_text_col = (55, 48, 43, 255)
        pill_bg = (250, 244, 234, 255)
        pill_col = (200, 75, 49, 255)
        divider_col = (200, 190, 175, 255)
        foot_left_col = (29, 78, 216, 255)     # Editorial Cobalt
        foot_right_col = (105, 95, 86, 255)
    else:
        card_outer_bg = (24, 20, 18, 255)      # Studio Espresso
        card_inner_bg = (31, 26, 23, 255)
        outer_border = (217, 119, 6, 255)      # Warm Amber
        inner_border = (52, 211, 153, 130)
        header_bg = (42, 34, 29, 255)
        header_col = (251, 191, 36, 255)
        dot_col = (249, 115, 22, 255)
        head_col = (245, 239, 230, 255)
        check_mark_col = (52, 211, 153, 255)
        check_text_col = (214, 205, 194, 255)
        pill_bg = (38, 31, 24, 255)
        pill_col = (251, 191, 36, 255)
        divider_col = (75, 64, 56, 255)
        foot_left_col = (96, 165, 250, 255)
        foot_right_col = (156, 144, 134, 255)

    draw.rounded_rectangle([2, 2, W - 3, H - 3], radius=24, fill=card_outer_bg, outline=outer_border, width=3)
    draw.rounded_rectangle([8, 8, W - 9, H - 9], radius=20, fill=card_inner_bg, outline=inner_border, width=1)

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
    draw.text((rx, 72), headline, fill=head_col, font=f_head)

    cy = 106
    for line in checks:
        draw.text((rx, cy), line[:1], fill=check_mark_col, font=f_check)
        draw.text((rx + 14, cy), line[1:], fill=check_text_col, font=f_check)
        cy += 25

    pill_box = [rx, 212, W - 24, 250]
    draw.rounded_rectangle(pill_box, radius=10, fill=pill_bg, outline=pill_col, width=2)
    draw.text((rx + 14, 224), pill_text, fill=pill_col, font=f_pill)

    draw.line([(24, 270), (W - 24, 270)], fill=divider_col, width=1)
    draw.text((24, 283), footer_left, fill=foot_left_col, font=f_foot_b)
    fb = draw.textbbox((24, 283), footer_left, font=f_foot_b)
    draw.text((fb[2] + 8, 284), footer_right, fill=foot_right_col, font=f_foot)

    return img


def build_app_icon(clean_white: Image.Image, sticker_dark: Image.Image, style: int = 1, size: int = 1024) -> Image.Image:
    """
    Style 1 (Default): Gallery Daylight Editorial Squircle (Warm Cream #FAF6EE, Espresso Ink border, Terracotta craft badge dot)
    Style 2: Studio Espresso Dark Squircle (Warm Vinyl Dark #1B1613, Amber ring, sticker character)
    Style 3: Bauhaus Cobalt & Vermilion Squircle
    """
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    pad = int(size * 0.04)
    rad = int(size * 0.22)
    bw = max(4, int(size * 0.028))

    if style == 1:
        draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=(250, 246, 238, 255), outline=(28, 25, 23, 255), width=bw)
        inner_pad = int(size * 0.08)
        char_sz = size - inner_pad * 2
        ch = sticker_dark.resize((char_sz, char_sz), Image.Resampling.LANCZOS)
        img.alpha_composite(ch, (inner_pad, inner_pad))
        dot_r = int(size * 0.075)
        cx, cy = int(size * 0.80), int(size * 0.80)
        draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=(200, 75, 49, 255), outline=(250, 246, 238, 255), width=max(2, bw // 2))
    elif style == 2:
        draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=(24, 20, 18, 255), outline=(217, 119, 6, 255), width=bw)
        inner_pad = int(size * 0.08)
        char_sz = size - inner_pad * 2
        ch = sticker_dark.resize((char_sz, char_sz), Image.Resampling.LANCZOS)
        img.alpha_composite(ch, (inner_pad, inner_pad))
        dot_r = int(size * 0.075)
        cx, cy = int(size * 0.80), int(size * 0.80)
        draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=(52, 211, 153, 255), outline=(24, 20, 18, 255), width=max(2, bw // 2))
    else:
        draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=(255, 255, 255, 255), outline=(0, 56, 168, 255), width=bw)
        inner_pad = int(size * 0.08)
        char_sz = size - inner_pad * 2
        ch = sticker_dark.resize((char_sz, char_sz), Image.Resampling.LANCZOS)
        img.alpha_composite(ch, (inner_pad, inner_pad))
        dot_r = int(size * 0.075)
        cx, cy = int(size * 0.80), int(size * 0.80)
        draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=(217, 43, 43, 255), outline=(255, 255, 255, 255), width=max(2, bw // 2))

    return img


def build_dual_hero_png(samuel_white: Image.Image, samantha_white: Image.Image) -> Image.Image:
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
    iconutil_bin = "/usr/bin/iconutil" if os.path.exists("/usr/bin/iconutil") else shutil.which("iconutil")
    if not iconutil_bin:
        print("Warning: iconutil not found; skipping .icns generation", file=sys.stderr)
        return
    try:
        subprocess.run(
            [iconutil_bin, "-c", "icns", str(iconset_dir), "-o", str(out_dir / "hipster.icns")],
            check=True,
            capture_output=True,
            text=True,
        )
    except (subprocess.CalledProcessError, OSError) as exc:
        detail = exc.stderr.strip() if isinstance(exc, subprocess.CalledProcessError) and exc.stderr else str(exc)
        print(f"Warning: iconutil failed to generate .icns ({detail}); skipping .icns generation", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--persona", choices=["samuel", "samantha"], default="samuel", help="Active persona to promote to default assets/hero.png & favicon.ico")
    parser.add_argument("--icon", type=int, choices=[1, 2, 3], default=1, help="Icon style (1=Gallery Daylight, 2=Studio Espresso, 3=Bauhaus AAA)")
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

        clean_white.save(ASSETS / f"hero-{p_name}.png")
        clean_white.save(ASSETS / f"logo-{p_name}.png")
        sticker_dark.save(ASSETS / f"logo-{p_name}-dark.png")

        # Gallery Daylight (default light) & Studio Espresso (adaptive dark) badges
        b_light = build_badge_png(sticker_dark, theme="gallery")
        b_dark = build_badge_png(sticker_dark, theme="espresso")
        b_light.save(ASSETS / f"badge-{p_name}.png")
        b_dark.save(ASSETS / f"badge-{p_name}-dark.png")
        (ASSETS / f"badge-{p_name}.svg").write_text(
            wrap_svg_with_png(
                b_light,
                456,
                28,
                "Hipster Verified — Obvious (<5s) · Polished (5 States) · Live-Verified",
                "Hipster Verified: Obvious, Polished, Live-Verified",
            ),
            encoding="utf-8",
        )
        (ASSETS / f"badge-{p_name}-dark.svg").write_text(
            wrap_svg_with_png(
                b_dark,
                456,
                28,
                "Hipster Verified — Obvious (<5s) · Polished (5 States) · Live-Verified",
                "Hipster Verified: Obvious, Polished, Live-Verified",
            ),
            encoding="utf-8",
        )

        # Gallery Daylight (default light) & Studio Espresso (adaptive dark) seals
        s_light = build_seal_png(sticker_dark, theme="gallery")
        s_dark = build_seal_png(sticker_dark, theme="espresso")
        s_light.save(ASSETS / f"seal-{p_name}.png")
        s_dark.save(ASSETS / f"seal-{p_name}-dark.png")
        (ASSETS / f"seal-{p_name}.svg").write_text(
            wrap_svg_with_png(
                s_light,
                380,
                182,
                "Polished & Live-Verified with Hipster — Slick Sammy Verified",
                "Polished and Live-Verified with Hipster: Obvious, Polished, Live-Verified",
            ),
            encoding="utf-8",
        )
        (ASSETS / f"seal-{p_name}-dark.svg").write_text(
            wrap_svg_with_png(
                s_dark,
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

    dual_hero = build_dual_hero_png(personas["samuel"][1], personas["samantha"][1])
    dual_hero.save(ASSETS / "hero-dual.png")

    active = args.persona
    shutil.copyfile(ASSETS / f"hero-{active}.png", ASSETS / "hero.png")
    shutil.copyfile(ASSETS / f"logo-{active}.png", ASSETS / "logo.png")
    shutil.copyfile(ASSETS / f"logo-{active}-dark.png", ASSETS / "logo-dark.png")
    shutil.copyfile(ASSETS / f"badge-{active}.png", ASSETS / "badge.png")
    shutil.copyfile(ASSETS / f"badge-{active}.svg", ASSETS / "badge.svg")
    shutil.copyfile(ASSETS / f"badge-{active}-dark.png", ASSETS / "badge-dark.png")
    shutil.copyfile(ASSETS / f"badge-{active}-dark.svg", ASSETS / "badge-dark.svg")
    shutil.copyfile(ASSETS / f"seal-{active}.png", ASSETS / "seal.png")
    shutil.copyfile(ASSETS / f"seal-{active}.svg", ASSETS / "seal.svg")
    shutil.copyfile(ASSETS / f"seal-{active}-dark.png", ASSETS / "seal-dark.png")
    shutil.copyfile(ASSETS / f"seal-{active}-dark.svg", ASSETS / "seal-dark.svg")

    _, act_white, _, act_sticker = personas[active]
    master_icon = build_app_icon(act_white, act_sticker, style=args.icon, size=1024)
    export_icon_suite(master_icon, ICONS_DIR, ROOT / "favicon.ico")
    print(f"Built multi-theme (Gallery Daylight + Studio Espresso) assets for Samuel (A) & Samantha (C); active='{active}'")


if __name__ == "__main__":
    main()
