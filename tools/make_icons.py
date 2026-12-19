#!/usr/bin/env python3
"""生成轻译的简单本地图标（不依赖外部素材）。"""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def find_font() -> str:
    candidates = [
        Path("C:/Windows/Fonts/simsun.ttc"),
        Path("C:/Windows/Fonts/msyhbd.ttc"),
        Path("C:/Windows/Fonts/msyh.ttc"),
        Path("C:/Windows/Fonts/simhei.ttf"),
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    raise FileNotFoundError("找不到可用的中文字体，请修改 make_icons.py 中的字体路径")


def main() -> None:
    out = Path(__file__).resolve().parents[1] / "extension" / "icons"
    out.mkdir(parents=True, exist_ok=True)
    font_path = find_font()
    for size in (16, 32, 48, 128):
        scale = 4
        large = size * scale
        image = Image.new("RGBA", (large, large), (0, 0, 0, 0))
        draw = ImageDraw.Draw(image)
        radius = int(large * 0.23)
        margin = int(large * 0.035)
        draw.rounded_rectangle(
            (margin, margin, large - margin - 1, large - margin - 1),
            radius=radius,
            fill="#20251f",
            outline="#d7c191",
            width=max(scale, int(large * 0.035)),
        )
        font = ImageFont.truetype(font_path, int(large * 0.60))
        box = draw.textbbox((0, 0), "译", font=font)
        x = (large - (box[2] - box[0])) / 2 - box[0]
        y = (large - (box[3] - box[1])) / 2 - box[1] - large * 0.01
        draw.text((x, y), "译", font=font, fill="#f1e3c3")
        image = image.resize((size, size), Image.Resampling.LANCZOS)
        image.save(out / f"icon{size}.png")
        print(out / f"icon{size}.png")


if __name__ == "__main__":
    main()
