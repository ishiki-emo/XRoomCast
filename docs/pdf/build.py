"""
ガイド(docs/*.md)を、読みやすい PDF にする。

    python docs/pdf/build.py

Markdown を HTML にして(Python の markdown)、Chrome の印刷で PDF に書き出す。
出来上がりは docs/pdf/ の下(管理者ガイド.pdf など)。画像は docs/images/ のものをそのまま使う。
見た目は配信者コンソールと同じ、淡いピンク・ラベンダー・ミントの丸い雰囲気に揃える。
"""

from __future__ import annotations

import html
import re
import shutil
import subprocess
import sys
from pathlib import Path

import markdown

DOCS = Path(__file__).resolve().parent.parent
OUT = DOCS / "pdf"
WORK = OUT / "_build"

GUIDES = [
    ("管理者ガイド", "XRoomCast を運営する人へ"),
    ("配信者ガイド", "はじめてでも大丈夫"),
    ("視聴者ガイド", "URLを開くだけで見られます"),
]

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "google-chrome",
    "chromium",
]

CSS = """
@page {
  size: A4;
  margin: 16mm 15mm 18mm;
  @bottom-center {
    content: "XRoomCast  ·  " counter(page) " / " counter(pages);
    font-family: 'BIZ UDPGothic', 'Yu Gothic UI', sans-serif;
    font-size: 8.5pt;
    color: #9a88ac;
  }
}
:root {
  --text: #3d2b4f;
  --muted: #7d6b90;
  --pink: #ff6fa8;
  --lavender: #9b7cf6;
  --mint: #22b98a;
  --soft: #fbf3ff;
  --line: #f0dcef;
  --gradient: linear-gradient(135deg, #ff7eb3 0%, #b48cff 100%);
}
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  margin: 0;
  color: var(--text);
  font-family: 'M PLUS Rounded 1c', 'BIZ UDPGothic', 'Yu Gothic UI', 'Meiryo', sans-serif;
  font-size: 10.5pt;
  line-height: 1.85;
}
/* 表紙 */
.cover {
  height: 255mm;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 0 8mm;
  border-radius: 10mm;
  background:
    radial-gradient(circle at 12% 10%, rgba(255, 166, 207, 0.55), transparent 40%),
    radial-gradient(circle at 90% 18%, rgba(190, 168, 255, 0.5), transparent 42%),
    radial-gradient(circle at 50% 100%, rgba(150, 236, 210, 0.45), transparent 46%),
    #fff6fb;
  page-break-after: always;
}
.brand {
  align-self: flex-start;
  padding: 2mm 6mm;
  border-radius: 999px;
  background: var(--gradient);
  color: #fff;
  font-weight: 800;
  letter-spacing: 0.08em;
  font-size: 12pt;
}
.cover h1 {
  display: block;
  margin: 8mm 0 3mm;
  font-size: 34pt;
  font-weight: 800;
  line-height: 1.3;
  /* グラデーションの文字は PDF で枠が出るので、無地のピンクにする */
  color: var(--pink);
}
.cover .tagline { font-size: 15pt; font-weight: 700; color: var(--muted); margin: 0; }
.cover .toc {
  margin-top: 14mm;
  padding: 6mm 8mm;
  border-radius: 6mm;
  background: rgba(255, 255, 255, 0.75);
  border: 0.6mm solid var(--line);
}
.cover .toc h2 { margin: 0 0 2mm; padding: 0; background: none; font-size: 12pt; color: var(--lavender); }
.cover .toc ol { margin: 0; padding-left: 6mm; font-size: 10.5pt; }
/* 本文 */
h1 { display: none; }
h2 {
  margin: 9mm 0 3mm;
  padding: 2mm 5mm;
  border-radius: 999px;
  background: var(--gradient);
  color: #fff;
  font-size: 14pt;
  font-weight: 800;
  page-break-after: avoid;
  break-after: avoid;
}
h3 {
  margin: 6mm 0 2mm;
  padding-left: 3mm;
  border-left: 1.4mm solid var(--pink);
  font-size: 12pt;
  font-weight: 800;
  page-break-after: avoid;
  break-after: avoid;
}
h4 { font-size: 11pt; margin: 4mm 0 1mm; }
p { margin: 2mm 0; }
strong { color: #c2357a; }
a { color: var(--lavender); text-decoration: none; }
code {
  padding: 0.2mm 1.4mm;
  border-radius: 1.4mm;
  background: var(--soft);
  font-family: 'Consolas', 'BIZ UDGothic', monospace;
  font-size: 0.92em;
}
pre {
  padding: 3mm 4mm;
  border-radius: 3mm;
  background: var(--soft);
  border: 0.4mm solid var(--line);
  font-size: 8.5pt;
  line-height: 1.6;
  white-space: pre-wrap;
  break-inside: avoid;
}
pre code { padding: 0; background: none; }
blockquote {
  margin: 3mm 0;
  padding: 2mm 5mm;
  border-radius: 3mm;
  background: #fff1f7;
  border-left: 1.4mm solid var(--pink);
  color: var(--text);
}
table {
  width: 100%;
  margin: 3mm 0;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 9.5pt;
  line-height: 1.6;
  border: 0.4mm solid var(--line);
  border-radius: 3mm;
  overflow: hidden;
  break-inside: avoid;
}
th { background: var(--soft); color: var(--lavender); text-align: left; font-weight: 800; }
th, td { padding: 1.6mm 3mm; vertical-align: top; }
td { border-top: 0.3mm solid var(--line); }
ul, ol { padding-left: 6mm; margin: 2mm 0; }
li { margin: 0.6mm 0; }
img {
  display: block;
  max-width: 100%;
  margin: 3mm auto;
  border-radius: 3mm;
  border: 0.5mm solid var(--line);
  box-shadow: 0 1mm 4mm rgba(155, 124, 246, 0.18);
  break-inside: avoid;
}
/* 画像の下に、代わりの文(alt)を説明として出す */
figure { margin: 4mm 0; break-inside: avoid; text-align: center; }
figcaption { font-size: 8.5pt; color: var(--muted); }
hr { border: none; height: 0; margin: 4mm 0; }
"""


def find_chrome() -> str:
    for candidate in CHROME_CANDIDATES:
        if Path(candidate).exists() or shutil.which(candidate):
            return candidate
    sys.exit("Chrome / Edge が見つかりません")


def to_html(name: str, tagline: str) -> str:
    text = (DOCS / f"{name}.md").read_text(encoding="utf-8")
    # 番号付きの手順の中身は、GitHub に合わせて3文字下げで書いてある。Python の markdown は
    # 4文字下げでないと手順の中身と見なさないので、3の倍数の字下げを4の倍数に直す
    text = re.sub(
        r"^( +)(?=\S)",
        lambda m: " " * (len(m.group(1)) // 3 * 4) if len(m.group(1)) % 3 == 0 else m.group(1),
        text,
        flags=re.M,
    )
    # ガイドどうしのリンクは PDF どうしに、それ以外のリポジトリ内のリンクは GitHub へ向けない(文字だけ残す)
    text = re.sub(r"\]\((管理者ガイド|配信者ガイド|視聴者ガイド)\.md(#[^)]*)?\)", r"](\1.pdf)", text)
    text = re.sub(r"\]\((\.\./)?[^):]+\.md(#[^)]*)?\)", "](#)", text)
    body = markdown.markdown(
        text,
        extensions=["tables", "fenced_code", "sane_lists", "md_in_html", "toc"],
        extension_configs={"toc": {"slugify": lambda value, sep: re.sub(r"\s+", sep, value)}},
    )
    # 画像は図にして、alt を説明に出す
    body = re.sub(
        r'<p>\s*(<img [^>]*alt="([^"]*)"[^>]*>)\s*</p>',
        lambda m: f"<figure>{m.group(1)}<figcaption>{m.group(2)}</figcaption></figure>",
        body,
    )
    chapters = re.findall(r"<h2[^>]*>(.*?)</h2>", body)
    # 見出しの頭の「1.」などは、目次の番号と重なるので外す
    numbering = re.compile(r"^\d+\.\s*")
    toc = "".join(f"<li>{numbering.sub('', c)}</li>" for c in chapters)
    cover = (
        '<section class="cover">'
        '<div class="brand">✦ XRoomCast</div>'
        f"<h1>{html.escape(name)}</h1>"
        f'<p class="tagline">{html.escape(tagline)}</p>'
        f'<div class="toc"><h2>もくじ</h2><ol>{toc}</ol></div>'
        "</section>"
    )
    return (
        "<!doctype html><html lang='ja'><head><meta charset='utf-8'>"
        f"<base href='{DOCS.as_uri()}/'>"
        "<link rel='stylesheet' href='https://fonts.googleapis.com/css2?family=M+PLUS+Rounded+1c:wght@400;700;800&display=block'>"
        f"<title>{html.escape(name)} | XRoomCast</title><style>{CSS}</style></head>"
        f"<body>{cover}{body}</body></html>"
    )


def main() -> None:
    chrome = find_chrome()
    WORK.mkdir(parents=True, exist_ok=True)
    for name, tagline in GUIDES:
        page = WORK / f"{name}.html"
        page.write_text(to_html(name, tagline), encoding="utf-8")
        pdf = OUT / f"{name}.pdf"
        subprocess.run(
            [
                chrome,
                "--headless=new",
                "--no-pdf-header-footer",
                "--virtual-time-budget=20000",
                "--allow-file-access-from-files",
                f"--print-to-pdf={pdf}",
                page.as_uri(),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        print(f"できました: {pdf.relative_to(DOCS.parent)}")
    shutil.rmtree(WORK)


if __name__ == "__main__":
    main()
