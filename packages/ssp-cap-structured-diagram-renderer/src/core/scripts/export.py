#!/usr/bin/env python3
"""Headless offline SVG exporter (pure Python stdlib; browser PNG rasterization disabled)."""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path


def extract_svg(html: str) -> str:
    m = re.search(r"<svg\b.*?</svg>", html, re.DOTALL)
    if not m:
        raise SystemExit("no <svg> element found; is this a rendered diagram page?")
    svg = m.group(0)
    if "xmlns=" not in svg.split(">", 1)[0]:
        svg = svg.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ', 1)
    return svg


def main(argv=None):
    ap = argparse.ArgumentParser(description="Export standalone SVG from rendered diagram HTML (headless SVG-only)")
    ap.add_argument("html")
    ap.add_argument("--svg", help="write a standalone .svg")
    ap.add_argument("--png", help="DISABLED in headless container; rejected with E_HEADLESS_SVG_ONLY")
    ap.add_argument("--scale", type=float, default=2.0)
    args = ap.parse_args(argv)

    if args.png:
        print(
            "E_HEADLESS_SVG_ONLY: PNG rasterization via local browser is disabled in headless offline container; use --svg instead.",
            file=sys.stderr,
        )
        return 3

    src = Path(args.html)
    if not src.exists():
        print(f"missing input: {src}", file=sys.stderr)
        return 2
    html = src.read_text(encoding="utf-8")
    svg = extract_svg(html)
    if not args.svg:
        print("nothing to do: pass --svg <path>", file=sys.stderr)
        return 2

    dst = Path(args.svg)
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(svg, encoding="utf-8")
    print(f"svg  {dst}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
