#!/usr/bin/env python3
"""
Tracking Harness 桌面端多分辨率图标生成脚本。

以 `apps/desktop/src-tauri/icons/icon.svg` 作为标准高清矢量源文件，
并结合专门优化的小尺寸紧凑版矢量图形，通过本地无头浏览器离线高精度栅格化，
导出 Tauri v2、Electron 与 Windows/macOS/Linux 所需全套图标资产。

@author ding.shichen
"""

from __future__ import annotations

import argparse
import base64
import io
import os
import re
import shutil
import struct
import subprocess
import tempfile
import textwrap
from pathlib import Path

from PIL import Image, ImageDraw

ICONS_DIR = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
STANDARD_SVG_PATH = ICONS_DIR / "icon.svg"

BROWSER_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]

COMPACT_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" fill="none">
  <defs>
    <linearGradient id="cBaseBg" x1="64" y1="32" x2="960" y2="992" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#312C29" />
      <stop offset="55%" stop-color="#1E1C1A" />
      <stop offset="100%" stop-color="#12100E" />
    </linearGradient>
    <radialGradient id="cWarmGlow" cx="72%" cy="28%" r="72%" gradientUnits="objectBoundingBox">
      <stop offset="0%" stop-color="#D97757" stop-opacity="0.34" />
      <stop offset="55%" stop-color="#C96442" stop-opacity="0.12" />
      <stop offset="100%" stop-color="#C96442" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="cBevel" x1="64" y1="32" x2="960" y2="992" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFF7EE" stop-opacity="0.34" />
      <stop offset="48%" stop-color="#FFF7EE" stop-opacity="0.12" />
      <stop offset="100%" stop-color="#D97757" stop-opacity="0.24" />
    </linearGradient>
    <linearGradient id="cOrbitTop" x1="250" y1="250" x2="635" y2="635" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FAD0B8" />
      <stop offset="100%" stop-color="#D97757" />
    </linearGradient>
    <linearGradient id="cOrbitBottom" x1="390" y1="390" x2="774" y2="774" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F2A482" />
      <stop offset="100%" stop-color="#B85635" />
    </linearGradient>
    <linearGradient id="cStarGrad" x1="310" y1="330" x2="680" y2="700" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFF6ED" />
      <stop offset="52%" stop-color="#EC9170" />
      <stop offset="100%" stop-color="#C96442" />
    </linearGradient>
    <linearGradient id="cCompanionGrad" x1="650" y1="220" x2="800" y2="375" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" />
      <stop offset="65%" stop-color="#F4AE8E" />
      <stop offset="100%" stop-color="#D97757" />
    </linearGradient>
    <clipPath id="cBaseClip">
      <rect x="32" y="32" width="960" height="960" rx="224" />
    </clipPath>
  </defs>

  <rect x="32" y="32" width="960" height="960" rx="224" fill="url(#cBaseBg)" />
  <g clip-path="url(#cBaseClip)">
    <rect x="32" y="32" width="960" height="960" fill="url(#cWarmGlow)" />

    <!-- 紧凑版加粗双轨环（圆心 512,512 半径 300，线宽 44） -->
    <path
      d="M 237.94 634.04 A 300 300 0 0 1 634.04 237.94"
      stroke="url(#cOrbitTop)"
      stroke-width="44"
      stroke-linecap="round"
    />
    <path
      d="M 786.06 389.96 A 300 300 0 0 1 389.96 786.06"
      stroke="url(#cOrbitBottom)"
      stroke-width="44"
      stroke-linecap="round"
    />

    <!-- 左下放大锚点圆珠 (135°, r=300 -> 299.87, 724.13) -->
    <circle cx="299.87" cy="724.13" r="34" fill="#F8C8AE" />

    <!-- 紧凑版放大四芒主星（中心 494, 530，外径 234） -->
    <path
      d="M 494 296 C 510.38 436.4 587.6 513.62 728 530 C 587.6 546.38 510.38 623.6 494 764 C 477.62 623.6 400.4 546.38 260 530 C 400.4 513.62 477.62 436.4 494 296 Z"
      fill="url(#cStarGrad)"
    />
    <path
      d="M 494 296 C 477.62 436.4 400.4 513.62 260 530 L 494 530 Z"
      fill="#FFF9F2"
      fill-opacity="0.38"
    />

    <!-- 紧凑版放大副星（中心 724, 300，外径 98） -->
    <path
      d="M 724 202 C 730.86 260.8 763.2 293.14 822 300 C 763.2 306.86 730.86 339.2 724 398 C 717.14 339.2 684.8 306.86 626 300 C 684.8 293.14 717.14 260.8 724 202 Z"
      fill="url(#cCompanionGrad)"
    />
  </g>
  <rect x="35" y="35" width="954" height="954" rx="221" stroke="url(#cBevel)" stroke-width="6" />
</svg>
"""


def find_browser() -> str:
    """查找本地可用的 Chromium 内核浏览器以离线栅格化 SVG。"""
    for candidate in BROWSER_CANDIDATES:
        if os.path.exists(candidate):
            return candidate
    for name in ("chrome", "msedge", "chromium"):
        found = shutil.which(name)
        if found:
            return found
    raise RuntimeError("未找到 Chrome 或 Edge，无法离线栅格化 SVG 图标。")


def rasterize_svg_via_browser(svg_text: str, render_size: int = 2048) -> Image.Image:
    """使用无头浏览器将 SVG 离线渲染为透明 RGBA PNG（2x 超采样母版）。"""
    browser = find_browser()
    svg_b64 = base64.b64encode(svg_text.encode("utf-8")).decode("ascii")
    html = textwrap.dedent(
        f"""\
        <!doctype html>
        <html>
          <head><meta charset="utf-8" /></head>
          <body>
            <pre id="png-out"></pre>
            <script>
              (function () {{
                const img = new Image();
                img.onload = function () {{
                  const canvas = document.createElement("canvas");
                  canvas.width = {render_size};
                  canvas.height = {render_size};
                  const ctx = canvas.getContext("2d");
                  ctx.clearRect(0, 0, {render_size}, {render_size});
                  ctx.drawImage(img, 0, 0, {render_size}, {render_size});
                  document.getElementById("png-out").textContent = canvas.toDataURL("image/png");
                  document.documentElement.setAttribute("data-ready", "1");
                }};
                img.onerror = function () {{
                  document.getElementById("png-out").textContent = "ERROR:SVG_LOAD_FAILED";
                }};
                img.src = "data:image/svg+xml;base64,{svg_b64}";
              }})();
            </script>
          </body>
        </html>
        """
    )

    with tempfile.TemporaryDirectory() as tmp_dir:
        html_path = Path(tmp_dir) / "render.html"
        html_path.write_text(html, encoding="utf-8")
        proc = subprocess.run(
            [
                browser,
                "--headless=new",
                "--disable-gpu",
                "--no-sandbox",
                "--dump-dom",
                "--virtual-time-budget=3000",
                html_path.as_uri(),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"无头浏览器渲染失败 (exit={proc.returncode}): {proc.stderr.strip()}")

        match = re.search(
            r'<pre id="png-out">(data:image/png;base64,[^<]+)</pre>',
            proc.stdout,
        )
        if not match:
            raise RuntimeError(f"未能从无头浏览器 DOM 中提取 PNG 数据: {proc.stdout[:400]}")

        data_url = match.group(1)
        png_bytes = base64.b64decode(data_url.split(",", 1)[1])
        img = Image.open(io.BytesIO(png_bytes)).convert("RGBA")
        if img.size != (render_size, render_size):
            raise RuntimeError(f"期望渲染尺寸 {render_size}x{render_size}，实际为 {img.size}")
        return img


def resize_rgba(master: Image.Image, size: int) -> Image.Image:
    """使用高质量 Lanczos 重采样缩放至目标正方形尺寸。"""
    if master.size == (size, size):
        return master.copy()
    return master.resize((size, size), Image.Resampling.LANCZOS)


def encode_png(image: Image.Image) -> bytes:
    """将 RGBA 图像编码为优化 PNG 字节流。"""
    buf = io.BytesIO()
    image.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def build_ico(frames: list[tuple[int, Image.Image]]) -> bytes:
    """按 Windows ICO 规范将多尺寸 PNG 帧打包为 icon.ico。"""
    count = len(frames)
    header = struct.pack("<HHH", 0, 1, count)
    entries = bytearray()
    payload = bytearray()
    offset = 6 + 16 * count

    for size, img in frames:
        png_data = encode_png(img)
        dim_byte = 0 if size >= 256 else size
        entries.extend(
            struct.pack(
                "<BBBBHHII",
                dim_byte,
                dim_byte,
                0,
                0,
                1,
                32,
                len(png_data),
                offset,
            )
        )
        payload.extend(png_data)
        offset += len(png_data)

    return header + bytes(entries) + bytes(payload)


def build_icns(chunks: list[tuple[bytes, Image.Image]]) -> bytes:
    """按 Apple ICNS 规范将各尺寸 PNG 块打包为 icon.icns。"""
    body = bytearray()
    for chunk_type, img in chunks:
        if len(chunk_type) != 4:
            raise ValueError(f"非法 ICNS chunk 类型: {chunk_type!r}")
        png_data = encode_png(img)
        body.extend(chunk_type)
        body.extend(struct.pack(">I", 8 + len(png_data)))
        body.extend(png_data)

    total_len = 8 + len(body)
    return b"icns" + struct.pack(">I", total_len) + bytes(body)


def build_preview_sheet(
    standard_master: Image.Image,
    compact_master: Image.Image,
    output_path: Path,
) -> None:
    """生成多背景（浅米白、纯白、深炭、深任务栏）多尺寸视觉验收拼贴图。"""
    backgrounds = [
        ("#F3F1EA", "Light Sidebar #F3F1EA"),
        ("#FFFFFF", "Pure White #FFFFFF"),
        ("#1C1B19", "Dark Canvas #1C1B19"),
        ("#202020", "Windows Taskbar #202020"),
    ]
    sizes = [256, 128, 64, 32, 16]
    col_widths = [s + 40 for s in sizes]
    row_height = 310
    label_col_width = 240
    total_w = label_col_width + sum(col_widths) + 32
    total_h = len(backgrounds) * row_height + 40

    sheet = Image.new("RGBA", (total_w, total_h), "#161513")
    draw = ImageDraw.Draw(sheet)

    for r_idx, (bg_hex, label) in enumerate(backgrounds):
        y0 = 20 + r_idx * row_height
        draw.rounded_rectangle(
            [16, y0, total_w - 16, y0 + row_height - 16],
            radius=18,
            fill=bg_hex,
        )
        text_color = "#1F1E1D" if bg_hex in ("#F3F1EA", "#FFFFFF") else "#ECEAE4"
        draw.text((36, y0 + row_height // 2 - 14), label, fill=text_color)

        x_cursor = label_col_width
        for s_idx, size in enumerate(sizes):
            src = compact_master if size <= 48 else standard_master
            icon_img = resize_rgba(src, size)
            px = x_cursor + (col_widths[s_idx] - size) // 2
            py = y0 + (row_height - 16 - size) // 2
            sheet.alpha_composite(icon_img, (px, py))
            draw.text((x_cursor + col_widths[s_idx] // 2 - 14, y0 + row_height - 42), f"{size}px", fill=text_color)
            x_cursor += col_widths[s_idx]

    output_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(output_path, format="PNG")


def main() -> None:
    parser = argparse.ArgumentParser(description="生成 Tracking Harness Desktop 全套图标资产")
    parser.add_argument(
        "--preview",
        type=Path,
        default=None,
        help="可选：输出多背景多尺寸验收拼贴图路径",
    )
    args = parser.parse_args()

    if not STANDARD_SVG_PATH.exists():
        raise FileNotFoundError(f"找不到标准矢量源文件: {STANDARD_SVG_PATH}")

    standard_svg = STANDARD_SVG_PATH.read_text(encoding="utf-8")
    standard_master = rasterize_svg_via_browser(standard_svg, render_size=2048)
    compact_master = rasterize_svg_via_browser(COMPACT_SVG, render_size=2048)

    ICONS_DIR.mkdir(parents=True, exist_ok=True)

    # 1. PNG 系列（Tauri + Electron + Linux）
    png_targets = [
        ("icon.png", 1024, standard_master),
        ("128x128@2x.png", 256, standard_master),
        ("128x128.png", 128, standard_master),
        ("32x32.png", 32, compact_master),
    ]
    for filename, size, master in png_targets:
        out_path = ICONS_DIR / filename
        out_path.write_bytes(encode_png(resize_rgba(master, size)))

    # 2. Windows ICO（16/24/32/48 用紧凑版，64/128/256 用标准版）
    ico_frames = [
        (16, resize_rgba(compact_master, 16)),
        (24, resize_rgba(compact_master, 24)),
        (32, resize_rgba(compact_master, 32)),
        (48, resize_rgba(compact_master, 48)),
        (64, resize_rgba(standard_master, 64)),
        (128, resize_rgba(standard_master, 128)),
        (256, resize_rgba(standard_master, 256)),
    ]
    (ICONS_DIR / "icon.ico").write_bytes(build_ico(ico_frames))

    # 3. macOS ICNS（16/32 用紧凑版，64~1024 用标准版）
    icns_chunks = [
        (b"icp4", resize_rgba(compact_master, 16)),
        (b"icp5", resize_rgba(compact_master, 32)),
        (b"icp6", resize_rgba(standard_master, 64)),
        (b"ic07", resize_rgba(standard_master, 128)),
        (b"ic08", resize_rgba(standard_master, 256)),
        (b"ic09", resize_rgba(standard_master, 512)),
        (b"ic10", resize_rgba(standard_master, 1024)),
    ]
    (ICONS_DIR / "icon.icns").write_bytes(build_icns(icns_chunks))

    if args.preview is not None:
        build_preview_sheet(standard_master, compact_master, args.preview)

    print("Icons generated successfully in:", ICONS_DIR)


if __name__ == "__main__":
    main()
