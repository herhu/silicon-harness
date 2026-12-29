#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

NO_DATA_URI=1
if [[ "${1:-}" == "--with-data-uri" ]]; then
  NO_DATA_URI=0
fi

ORIG_README="$(mktemp)"
cp README.md "$ORIG_README"
restore_readme() {
  cp "$ORIG_README" README.md
  rm -f "$ORIG_README"
}
trap restore_readme EXIT

python3 - "$NO_DATA_URI" <<'PY'
import base64
import io
import json
import re
import sys
from pathlib import Path
from PIL import Image

no_data_uri = sys.argv[1] == "1"
ver = json.loads(Path("package.json").read_text(encoding="utf-8"))["version"]
text = Path("README.md").read_text(encoding="utf-8")

def to_webp_data_uri(src_path: str, max_w: int, quality: int = 85) -> str:
    im = Image.open(src_path).convert("RGB")
    if im.width > max_w:
        nh = int(round(im.height * (max_w / im.width)))
        im = im.resize((max_w, nh), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="WEBP", quality=quality, method=6)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/webp;base64,{b64}"

# 1. Replace the 5 shields.io badge <img> lines (blocked by lmstudio.ai CSP + stretched w-full)
badge_block_re = re.compile(
    r'<p>\s*<a href="https://github\.com/herhu/silicon-harness/releases/tag/v[^"]+">.*?MIT License.*?</a>\s*</p>',
    re.DOTALL,
)
meta_bar = (
    f'<p><strong>v{ver}</strong> &nbsp;&middot;&nbsp; '
    '<a href="https://github.com/herhu/silicon-harness">GitHub</a> &nbsp;&middot;&nbsp; '
    '<a href="https://github.com/herhu/silicon-harness/tree/main/rust">Rust Engine</a> &nbsp;&middot;&nbsp; '
    'macOS 14+ &middot; Linux &middot; Windows &nbsp;&middot;&nbsp; '
    '<a href="https://github.com/herhu/silicon-harness/blob/main/LICENSE">MIT License</a></p>'
)
text, n_badges = badge_block_re.subn(meta_bar, text, count=1)

# 2. Replace hero cover image
hero_url = "https://raw.githubusercontent.com/herhu/silicon-harness/main/assets/colo-cover-hero.png"
if no_data_uri:
    text = re.sub(
        r'<img src="' + re.escape(hero_url) + r'"[^>]*/>\s*',
        "",
        text,
    )
else:
    hero_uri = to_webp_data_uri("assets/colo-cover-hero.png", max_w=1280, quality=85)
    text = text.replace(hero_url, hero_uri)

# 3. Replace showcase strip image
strip_url = "https://raw.githubusercontent.com/herhu/silicon-harness/main/assets/colo-showcase-strip.png"
if no_data_uri:
    text = re.sub(
        r'<div align="center">\s*<img src="' + re.escape(strip_url) + r'"[^>]*/>\s*</div>\s*',
        '> **Colo Views:** [View Agent Pet, Working Bar &amp; Expanded HUD Screenshot on GitHub](https://github.com/herhu/silicon-harness#colo--macos-dynamic-island-hud--pet)\n\n',
        text,
    )
else:
    strip_uri = to_webp_data_uri("assets/colo-showcase-strip.png", max_w=1200, quality=85)
    text = text.replace(strip_url, strip_uri)

# 4. Replace blocked animated GIF with clean clickable preview link
gif_url = "https://raw.githubusercontent.com/herhu/silicon-harness/main/assets/colo-demo-preview.gif"
text = re.sub(
    r'<img src="' + re.escape(gif_url) + r'"[^>]*/>\s*',
    '<p><strong><a href="https://github.com/herhu/silicon-harness#live-demo">&#9654; Watch Live 1080p Demo &amp; Animated Preview on GitHub</a></strong></p>\n  ',
    text,
)

# Safety: verify zero external blocked image hosts remain
assert "raw.githubusercontent.com" not in text, "leftover raw.githubusercontent.com URL!"
assert "img.shields.io" not in text, "leftover img.shields.io URL!"

Path("README.md").write_text(text, encoding="utf-8")
print(f"Prepared Hub README (no_data_uri={no_data_uri}, bytes={len(text.encode('utf-8'))}, badges_replaced={n_badges})")
PY

DESC="All-in-one Rust + TypeScript + Swift local agent harness & macOS Colo Dynamic Island HUD for LM Studio Desktop & Bionic (v$(python3 -c 'import json; print(json.load(open("package.json"))["version"])'))."
lms push --write-revision -y --description "$DESC"
