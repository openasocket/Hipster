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
import math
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

PERSONA_CODENAMES = {
    "samuel": "SLICK SAMUEL",
    "samantha": "SLICK SAMANTHA",
}


def load_persona_portraits(p_name: str, fallback_path: Path) -> tuple[Image.Image, Image.Image, Image.Image]:
    """Loads canonical refreshed portraits from assets/logo-*.png when present, else extracts from fallback_path."""
    light_path = ASSETS / f"logo-{p_name}.png"
    dark_path = ASSETS / f"logo-{p_name}-dark.png"
    if light_path.exists() and dark_path.exists():
        clean_white = Image.open(light_path).convert("RGBA")
        sticker_dark = Image.open(dark_path).convert("RGBA")
        return clean_white, sticker_dark, sticker_dark
    if not fallback_path.exists():
        raise SystemExit(f"Missing character portrait for {p_name}: {fallback_path}")
    return extract_ink_and_sticker(fallback_path)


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


def _star4_points(cx: float, cy: float, r_outer: float, r_inner: float) -> list[tuple[float, float]]:
    pts = []
    for i in range(8):
        ang = -math.pi / 2 + i * (math.pi / 4)
        r = r_outer if i % 2 == 0 else r_inner
        pts.append((cx + math.cos(ang) * r, cy + math.sin(ang) * r))
    return pts


def _rosette_points(cx: float, cy: float, r_outer: float, notches: int, tooth_depth: float) -> list[tuple[float, float]]:
    pts = []
    total = notches * 2
    r_inner = r_outer - tooth_depth
    for i in range(total):
        ang = -math.pi / 2 + i * (2 * math.pi / total)
        r = r_outer if i % 2 == 0 else r_inner
        pts.append((cx + math.cos(ang) * r, cy + math.sin(ang) * r))
    return pts


def build_seal_png(sticker_img: Image.Image, theme: str = "gallery", codename: str = "SLICK SAMUEL") -> Image.Image:
    """Build canonical 512x512 serrated tax-stamp verification medallion (2x supersampled)."""
    S = 2  # 2x supersampling -> 1024x1024 downsampled to 512x512 via LANCZOS
    W = H = 512 * S
    cx = cy = 256 * S

    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if theme in ("gallery", "light"):
        ground = (250, 246, 238, 255)      # #FAF6EE Light Ground
        surface = (242, 236, 225, 255)     # #F2ECE1 Warm Parchment
        ink = (24, 21, 18, 255)            # #181512 Espresso Ink
        accent = (200, 75, 49, 255)        # #C84B31 Terracotta
        accent2 = (31, 122, 83, 255)       # #1F7A53 Botanical Sage
        ribbon_fill = (185, 56, 34, 255)   # #B93822 Deep Terracotta (WCAG AA >= 5.3:1 w/ #FFF)
        rim_outline = (24, 21, 18, 64)
    else:
        ground = (20, 17, 15, 255)         # #14110F Dark Ground
        surface = (31, 26, 23, 255)        # #1F1A17 Roasted Walnut
        ink = (245, 239, 230, 255)         # #F5EFE6 Warm Cream
        accent = (217, 119, 6, 255)        # #D97706 Warm Amber
        accent2 = (52, 211, 153, 255)      # #34D399 Signal Emerald
        ribbon_fill = (180, 83, 9, 255)    # #B45309 Burnished Amber (WCAG AA >= 5.0:1 w/ #FFF)
        rim_outline = (245, 239, 230, 55)

    # 1. Outer 36-tooth serrated tax-stamp rosette
    rosette = _rosette_points(cx, cy, 238 * S, 36, 16 * S)
    draw.polygon(rosette, fill=accent)

    # 2. Inner verification ring band
    r_band = 210 * S
    draw.ellipse([cx - r_band, cy - r_band, cx + r_band, cy + r_band], fill=ground)

    r_ring1 = 203 * S
    draw.ellipse([cx - r_ring1, cy - r_ring1, cx + r_ring1, cy + r_ring1], outline=accent2, width=5 * S)

    r_ring2 = 182 * S
    draw.ellipse([cx - r_ring2, cy - r_ring2, cx + r_ring2, cy + r_ring2], outline=accent, width=int(2.5 * S))

    # 3. 6 perimeter 4-point stars along the open left/right verification ring arcs
    #    (2, 3, 4, 8, 9, 10 o'clock — never clipped by top or bottom banners)
    for i in (0, 1, 5, 6, 7, 11):
        ang = i * (2 * math.pi / 12)
        sx = cx + math.cos(ang) * (192.5 * S)
        sy = cy + math.sin(ang) * (192.5 * S)
        star_col = accent2 if i in (0, 6) else accent
        draw.polygon(_star4_points(sx, sy, 8.0 * S, 2.8 * S), fill=star_col)

    # 4. Centerpiece circular portrait medallion
    med_cx, med_cy = cx, 256 * S
    r_med = 156 * S
    draw.ellipse(
        [med_cx - r_med, med_cy - r_med, med_cx + r_med, med_cy + r_med],
        fill=surface,
    )

    # Clip canonical comic-ink sticker cleanly inside inner circle and alpha-composite
    # over the themed `surface` fill so dark mode keeps its rich dark walnut medallion backdrop.
    r_clip = 150 * S
    portrait_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    char_size = int(280 * S)
    char_resized = sticker_img.resize((char_size, char_size), Image.Resampling.LANCZOS)
    px = int(med_cx - char_size // 2)
    py = int(med_cy - char_size // 2 + 4 * S)
    portrait_layer.alpha_composite(char_resized, (px, py))

    clip_mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(clip_mask).ellipse(
        [med_cx - r_clip, med_cy - r_clip, med_cx + r_clip, med_cy + r_clip],
        fill=255,
    )
    r_ch, g_ch, b_ch, a_ch = portrait_layer.split()
    clipped_alpha = Image.composite(a_ch, Image.new("L", (W, H), 0), clip_mask)
    clipped_portrait = Image.merge("RGBA", (r_ch, g_ch, b_ch, clipped_alpha))
    img.alpha_composite(clipped_portrait)

    # Crisp medallion rim + subtle inner hairline
    draw.ellipse(
        [med_cx - r_med, med_cy - r_med, med_cx + r_med, med_cy + r_med],
        outline=accent,
        width=int(4.5 * S),
    )
    r_inner_rim = 149 * S
    draw.ellipse(
        [med_cx - r_inner_rim, med_cy - r_inner_rim, med_cx + r_inner_rim, med_cy + r_inner_rim],
        outline=rim_outline,
        width=int(1.5 * S),
    )

    # 5. Top identity pill: HIPSTER · SLICK SAMUEL / HIPSTER · SLICK SAMANTHA
    top_w, top_h = 306 * S, 40 * S
    top_x = cx - top_w // 2
    top_y = 54 * S
    draw.rounded_rectangle(
        [top_x, top_y, top_x + top_w, top_y + top_h],
        radius=20 * S,
        fill=ground,
        outline=accent,
        width=3 * S,
    )
    f_top = load_mono_font(15 * S, bold=True)
    top_label = f"HIPSTER · {codename}"
    tb = draw.textbbox((0, 0), top_label, font=f_top)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    draw.text(
        (cx - tw / 2 - tb[0], top_y + (top_h - th) / 2 - tb[1]),
        top_label,
        fill=ink,
        font=f_top,
    )

    # 6. Bottom verification ribbon pill: [check] LIVE-GLASS VERIFIED [4-point star]
    bot_w, bot_h = 312 * S, 44 * S
    bot_x = cx - bot_w // 2
    bot_y = 406 * S
    draw.rounded_rectangle(
        [bot_x, bot_y, bot_x + bot_w, bot_y + bot_h],
        radius=22 * S,
        fill=ribbon_fill,
        outline=ground,
        width=int(3.5 * S),
    )
    f_bot = load_mono_font(16 * S, bold=True)
    bot_label = "LIVE-GLASS VERIFIED"
    bb = draw.textbbox((0, 0), bot_label, font=f_bot)
    bw, bh = bb[2] - bb[0], bb[3] - bb[1]
    check_w = 14 * S
    star_w = 14 * S
    gap = 11 * S
    total_w = check_w + gap + bw + gap + star_w
    start_x = cx - total_w / 2
    mid_y = bot_y + bot_h / 2

    # Vector checkmark (left)
    ck_x = start_x
    draw.line(
        [
            (ck_x, mid_y + 1 * S),
            (ck_x + 4.5 * S, mid_y + 5.5 * S),
            (ck_x + 13 * S, mid_y - 5.5 * S),
        ],
        fill=(255, 255, 255, 255),
        width=int(2.8 * S),
        joint="curve",
    )
    # Centered label
    text_x = start_x + check_w + gap
    draw.text(
        (text_x - bb[0], mid_y - bh / 2 - bb[1]),
        bot_label,
        fill=(255, 255, 255, 255),
        font=f_bot,
    )
    # Vector 4-point star (right)
    star_cx = text_x + bw + gap + star_w / 2
    draw.polygon(_star4_points(star_cx, mid_y, 7.2 * S, 2.5 * S), fill=(255, 255, 255, 255))

    return img.resize((512, 512), Image.Resampling.LANCZOS)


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
    parser.add_argument("--seals-only", action="store_true", help="Rebuild only the 512x512 verification seals from canonical portraits")
    args = parser.parse_args()

    ASSETS.mkdir(parents=True, exist_ok=True)
    OPTS_DIR.mkdir(parents=True, exist_ok=True)
    ICONS_DIR.mkdir(parents=True, exist_ok=True)

    personas = {}
    for p_name, (label, path) in PERSONA_SOURCES.items():
        clean_white, transparent_ink, sticker_dark = load_persona_portraits(p_name, path)
        personas[p_name] = (label, clean_white, transparent_ink, sticker_dark)

        if not args.seals_only:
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

        # Canonical 512x512 serrated tax-stamp verification medallions (Light default + explicit Light/Dark PNG + SVG)
        codename = PERSONA_CODENAMES[p_name]
        s_light = build_seal_png(sticker_dark, theme="gallery", codename=codename)
        s_dark = build_seal_png(sticker_dark, theme="espresso", codename=codename)
        s_light.save(ASSETS / f"seal-{p_name}.png")
        s_light.save(ASSETS / f"seal-{p_name}-light.png")
        s_dark.save(ASSETS / f"seal-{p_name}-dark.png")

        title_light = f"Hipster ({codename}) Verification Seal — Live-Glass Verified (Light)"
        title_dark = f"Hipster ({codename}) Verification Seal — Live-Glass Verified (Dark)"
        aria = f"Hipster {codename} 512x512 serrated verification seal: Obvious, Polished, Live-Glass Verified"
        seal_light_svg = wrap_svg_with_png(s_light, 512, 512, title_light, aria)
        seal_dark_svg = wrap_svg_with_png(s_dark, 512, 512, title_dark, aria)
        (ASSETS / f"seal-{p_name}.svg").write_text(seal_light_svg, encoding="utf-8")
        (ASSETS / f"seal-{p_name}-light.svg").write_text(seal_light_svg, encoding="utf-8")
        (ASSETS / f"seal-{p_name}-dark.svg").write_text(seal_dark_svg, encoding="utf-8")

        if not args.seals_only:
            p_icon = build_app_icon(clean_white, sticker_dark, style=args.icon, size=1024)
            p_icon.save(ICONS_DIR / f"icon-{p_name}-1024.png")
            p_icon.save(
                ICONS_DIR / f"favicon-{p_name}.ico",
                format="ICO",
                sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
            )

    active = args.persona
    if not args.seals_only:
        dual_hero = build_dual_hero_png(personas["samuel"][1], personas["samantha"][1])
        dual_hero.save(ASSETS / "hero-dual.png")

        shutil.copyfile(ASSETS / f"hero-{active}.png", ASSETS / "hero.png")
        shutil.copyfile(ASSETS / f"logo-{active}.png", ASSETS / "logo.png")
        shutil.copyfile(ASSETS / f"logo-{active}-dark.png", ASSETS / "logo-dark.png")
        shutil.copyfile(ASSETS / f"badge-{active}.png", ASSETS / "badge.png")
        shutil.copyfile(ASSETS / f"badge-{active}.svg", ASSETS / "badge.svg")
        shutil.copyfile(ASSETS / f"badge-{active}-dark.png", ASSETS / "badge-dark.png")
        shutil.copyfile(ASSETS / f"badge-{active}-dark.svg", ASSETS / "badge-dark.svg")

        _, act_white, _, act_sticker = personas[active]
        master_icon = build_app_icon(act_white, act_sticker, style=args.icon, size=1024)
        export_icon_suite(master_icon, ICONS_DIR, ROOT / "favicon.ico")

    shutil.copyfile(ASSETS / f"seal-{active}.png", ASSETS / "seal.png")
    shutil.copyfile(ASSETS / f"seal-{active}.svg", ASSETS / "seal.svg")
    shutil.copyfile(ASSETS / f"seal-{active}-light.png", ASSETS / "seal-light.png")
    shutil.copyfile(ASSETS / f"seal-{active}-light.svg", ASSETS / "seal-light.svg")
    shutil.copyfile(ASSETS / f"seal-{active}-dark.png", ASSETS / "seal-dark.png")
    shutil.copyfile(ASSETS / f"seal-{active}-dark.svg", ASSETS / "seal-dark.svg")
    print(f"Built 512x512 serrated tax-stamp seals (seals_only={args.seals_only}) for Samuel & Samantha; active='{active}'")


if __name__ == "__main__":
    main()
