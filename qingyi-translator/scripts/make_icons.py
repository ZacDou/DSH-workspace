"""Generate the Qingyi extension icons without external assets."""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont


ROOT = Path(__file__).resolve().parent.parent
ICON_DIR = ROOT / "icons"
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
FONT_SEMIBOLD = r"C:\Windows\Fonts\msyh.ttc"


def lerp_color(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def make_master(size: int = 1024) -> Image.Image:
    s = size / 512.0
    pad = round(20 * s)
    box = (pad, pad, size - pad, size - pad)
    radius = round(116 * s)

    # Diagonal gradient: cobalt -> sky blue -> teal.
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    t = (xx + yy) / (2 * (size - 1))
    c0 = np.array([37, 99, 235], dtype=np.float32)   # #2563EB
    c1 = np.array([22, 134, 217], dtype=np.float32)  # #1686D9
    c2 = np.array([8, 145, 178], dtype=np.float32)   # #0891B2
    rgb = np.zeros((size, size, 3), dtype=np.uint8)
    lower = np.clip(t / 0.52, 0, 1)
    upper = np.clip((t - 0.52) / 0.48, 0, 1)
    for i in range(3):
        rgb[:, :, i] = np.round(
            np.where(t <= 0.52, c0[i] + (c1[i] - c0[i]) * lower, c1[i] + (c2[i] - c1[i]) * upper)
        ).astype(np.uint8)
    gradient = Image.fromarray(rgb, mode="RGB").convert("RGBA")

    # Soft top-left sheen.
    sheen = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(sheen)
    draw.ellipse(
        (round(-140 * s), round(-190 * s), round(390 * s), round(290 * s)),
        fill=(255, 255, 255, 42),
    )
    sheen = sheen.filter(ImageFilter.GaussianBlur(round(52 * s)))
    gradient = Image.alpha_composite(gradient, sheen)

    # Small sparkle in the upper-right corner.
    sparkle = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sparkle)
    cx, cy = round(386 * s), round(117 * s)
    r_long, r_short = round(35 * s), round(9 * s)
    sd.polygon(
        [
            (cx, cy - r_long), (cx + r_short, cy - r_short),
            (cx + r_long, cy), (cx + r_short, cy + r_short),
            (cx, cy + r_long), (cx - r_short, cy + r_short),
            (cx - r_long, cy), (cx - r_short, cy - r_short),
        ],
        fill=(255, 255, 255, 226),
    )
    sparkle = sparkle.filter(ImageFilter.GaussianBlur(round(0.8 * s)))
    gradient = Image.alpha_composite(gradient, sparkle)

    # Typographic mark "译" with a subtle soft shadow.
    glyph_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glyph_layer)
    font = ImageFont.truetype(FONT_BOLD, round(305 * s), index=0)
    gx, gy = round(247 * s), round(274 * s)
    shadow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    shd = ImageDraw.Draw(shadow)
    shd.text((gx, gy + round(14 * s)), "译", font=font, fill=(9, 49, 112, 78), anchor="mm")
    shadow = shadow.filter(ImageFilter.GaussianBlur(round(12 * s)))
    glyph_layer = Image.alpha_composite(glyph_layer, shadow)
    gd = ImageDraw.Draw(glyph_layer)
    gd.text((gx, gy), "译", font=font, fill=(255, 255, 255, 255), anchor="mm")
    gradient = Image.alpha_composite(gradient, glyph_layer)

    # Rounded mask with a faint inner border.
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(box, radius=radius, fill=255)
    result = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    result.paste(gradient, (0, 0), mask)

    border = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(border).rounded_rectangle(
        box, radius=radius, outline=(255, 255, 255, 74), width=max(2, round(4 * s))
    )
    return Image.alpha_composite(result, border)


def main() -> None:
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    master = make_master(1024)

    for px in (128, 48, 32, 16):
        if px >= 48:
            rendered = master.resize((px, px), Image.Resampling.LANCZOS)
        else:
            # Small sizes get their own supersampled render for cleaner strokes.
            temp = master.resize((px * 8, px * 8), Image.Resampling.LANCZOS)
            rendered = temp.resize((px, px), Image.Resampling.LANCZOS)
        rendered.save(ICON_DIR / f"icon{px}.png", optimize=True)

    # A contact sheet used by the README and visual review.
    sheet = Image.new("RGBA", (640, 260), (244, 247, 251, 255))
    for i, px in enumerate((16, 32, 48, 128)):
        icon = Image.open(ICON_DIR / f"icon{px}.png").convert("RGBA")
        x = 32 + i * 150
        sheet.alpha_composite(icon, (x, 66 + (128 - px) // 2))
    sheet.save(ROOT / "docs" / "icon-preview.png", optimize=True)


if __name__ == "__main__":
    main()
