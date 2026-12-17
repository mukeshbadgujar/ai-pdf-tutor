"""Turn a document into small readable chunks, each knowing where it sits on the page."""

import io
import re
import sys
from collections import Counter
from dataclasses import dataclass
from itertools import groupby

import pymupdf

VERSION = 5  # raise when chunks change, so saved documents are read again
MAX_CHARS = 900  # a paragraph stays whole unless it is longer than about a minute of speech
JOIN = {"text": 700, "code": 1200}  # short neighbours, such as the lines of a list, are taught together up to this size
DRAWN_WITH_LETTERS = re.compile(r"[│┌┐└┘├┤▼▲]|--+>|\+--|->[^\n()]*->")  # a diagram typed with line characters
SENTENCE_END = re.compile(r"(?<=[.!?।])\s+")


@dataclass
class Block:
    lines: list[tuple[str, tuple]]  # (text, rect in page points)
    kind: str  # heading | text | code | table | diagram
    size: float = 0  # font size of a section heading; 0 for anything else, such as a box title

    @property
    def text(self) -> str:
        return " ".join(t for t, _ in self.lines)


def to_pdf(data: bytes, ext: str) -> bytes:
    """Word, PowerPoint, EPUB, images and text all become PDF so the rest is one code path."""
    if ext == "pdf":
        return data
    with pymupdf.open(stream=data, filetype="txt" if ext == "md" else ext) as doc:
        return doc.convert_to_pdf()


def extract(pdf: bytes) -> dict:
    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        if doc.needs_pass:
            raise ValueError("This PDF is password protected.")
        pages = [_page_blocks(p) for p in doc]
        sizes = [[p.rect.width, p.rect.height] for p in doc]
        contents = doc.get_toc()

    repeated = _repeated_margins(pages, sizes)
    chunks = []
    headings = []  # [level, title, chunk number]
    above: list[tuple[float, str, int]] = []  # open headings, biggest first: (size, title, chunk number)
    for n, blocks in enumerate(pages):
        w, h = sizes[n]
        for block in _join_short([b for b in blocks if _margin_key(b, h) not in repeated]):
            if block.size:
                while above and above[-1][0] <= block.size:
                    above.pop()
            path = [title for _, title, _ in above]
            topic = above[-2 if len(above) > 1 else -1][2] if above else 0
            if block.size:
                above.append((block.size, block.text, len(chunks)))
                headings.append([len(path) + 1, block.text, len(chunks)])
            for text, rects in _split(block):
                if block.kind == "code" and DRAWN_WITH_LETTERS.search(text):
                    block.kind = "diagram"
                if not re.search(r"\w", text):
                    continue
                chunks.append({
                    "page": n,
                    "kind": block.kind,
                    "text": text,
                    "path": path,  # headings above this, from the main topic down
                    "topic": topic,  # where that main topic starts
                    "rects": [[r[0] / w, r[1] / h, r[2] / w, r[3] / h] for r in rects],
                })
    return {"version": VERSION, "pages": sizes, "chunks": chunks, "outline": _outline(contents, headings, chunks)}


def _outline(contents: list, headings: list, chunks: list) -> list[dict]:
    """The PDF's own table of contents if it has one, otherwise the headings we found."""
    if len(contents) > 2:
        plain = lambda s: re.sub(r"\W+", "", s).lower()
        found = []
        for level, title, page in contents:
            here = [i for i, c in enumerate(chunks) if c["page"] == page - 1]
            match = next((i for i in here if plain(title)[:40] in plain(chunks[i]["text"])), here[0] if here else None)
            if match is not None:
                found.append([level, title, match])
        headings = found
    if not headings:
        return []
    top = min(level for level, _, _ in headings)
    return [{"level": level - top, "title": " ".join(title.split()), "part": part} for level, title, part in headings]


def _diagrams(page) -> list[pymupdf.Rect]:
    """Where the diagrams and pictures are. Arrowheads give a drawn diagram away: nothing else on a page has them."""
    slanted = lambda i: i[0] == "l" and abs(i[1].x - i[2].x) > 0.8 and abs(i[1].y - i[2].y) > 0.8
    page_area = page.rect.get_area()
    shapes = [(d["rect"], any(slanted(i) for i in d["items"])) for d in page.get_drawings()]
    shapes = [(r + (-4, -4, 4, 4), slant) for r, slant in shapes if r.width * r.height < page_area * 0.6]
    heads = [r for r, slant in shapes if slant and r.width < 24 and r.height < 24]

    found = []
    for head in heads:
        if any(f.contains(head) for f in found):
            continue
        area, size = pymupdf.Rect(head), 0
        members, rest = [head], [r for r, _ in shapes]
        while size != len(members):  # the arrow touches a box, the box touches the next arrow, and so on
            size = len(members)
            touching = [r for r in rest if any(r.intersects(m) for m in members)]
            rest = [r for r in rest if r not in touching]
            members += touching
        for r in members:
            area |= r
        found.append(area)

    pictures = [pymupdf.Rect(i["bbox"]) & page.rect for i in page.get_image_info()]
    words = [pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2) for w in page.get_text("words")]
    # A picture with text printed over it is a background.
    found += [r for r in pictures if r.width > 120 and r.height > 80 and not any(r.contains(w) for w in words)]

    merged = []
    for r in found:
        for other in [m for m in merged if m.intersects(r)]:
            merged.remove(other)
            r = r | other
        merged.append(r)
    return [r for r in merged if r in pictures or sum(r.contains(h) for h in heads) >= 2]


def _page_blocks(page) -> list[Block]:
    diagrams = _diagrams(page)
    tables = [t for t in page.find_tables().tables if t.row_count > 1 and t.col_count > 1
              and not any(d.intersects(t.bbox) for d in diagrams)]
    raw = [b for b in page.get_text("dict")["blocks"] if b["type"] == 0]
    if sum(len(s["text"].strip()) for b in raw for l in b["lines"] for s in l["spans"]) < 20:
        return _ocr(page) if page.get_images() or page.get_drawings() else []

    sizes = Counter()
    for b in raw:
        for l in b["lines"]:
            for s in l["spans"]:
                sizes[round(s["size"], 1)] += len(s["text"])
    body = sizes.most_common(1)[0][0]

    out, seen = [], set()
    labels = [[] for _ in diagrams]
    for b in raw:
        cx, cy = (b["bbox"][0] + b["bbox"][2]) / 2, (b["bbox"][1] + b["bbox"][3]) / 2
        diagram = next((i for i, d in enumerate(diagrams) if d.contains((cx, cy))), None)
        if diagram is not None:
            labels[diagram].append((b["bbox"][1], " ".join("".join(s["text"] for s in l["spans"]).strip() for l in b["lines"])))
            continue
        table = next((i for i, t in enumerate(tables) if pymupdf.Rect(t.bbox).contains((cx, cy))), None)
        if table is not None:
            if table not in seen:
                seen.add(table)
                out.append(_table(tables[table]))
            continue

        spans = [s for l in b["lines"] for s in l["spans"] if s["text"].strip()]
        if not spans:
            continue
        chars = sum(len(s["text"]) for s in spans)
        mono = sum(len(s["text"]) for s in spans if s["flags"] & 8 or "mono" in s["font"].lower())
        bold = all(s["flags"] & 16 or "bold" in s["font"].lower() for s in spans)
        big = min(s["size"] for s in spans) > body * 1.15
        code = mono > chars * 0.7
        lines = []
        for l in b["lines"]:
            text = "".join(s["text"] for s in l["spans"])
            text = text.rstrip() if code else " ".join(text.split())
            if text.strip():
                lines.append((text, l["bbox"]))
        kind = "code" if code else "heading" if (big or bold) and chars < 140 else "text"
        # A diagram or listing is often stored as several blocks: keep it whole.
        if code and out and out[-1].kind == "code" and b["bbox"][1] - out[-1].lines[-1][1][3] < 14:
            out[-1].lines += lines
        else:
            size = round(max(s["size"] for s in spans), 1) if kind == "heading" else 0
            out.append(Block(lines, kind, size if size > body * 1.05 else 0))
    for area, found in zip(diagrams, labels):
        text = "\n".join(t for _, t in sorted(found) if t.strip()) or "Picture"
        below = next((i for i, o in enumerate(out) if o.lines[0][1][1] >= area.y0), len(out))
        out.insert(below, Block([(text, tuple(area & page.rect))], "diagram"))
    return out


def _table(table) -> Block:
    """The whole table is one chunk with one line per row."""
    rows = [(" | ".join(" ".join(c.split()) for c in cells if c and c.strip()), tuple(row.bbox))
            for row, cells in zip(table.rows, table.extract())]
    return Block([r for r in rows if r[0]], "table")


def _ocr(page) -> list[Block]:
    """Scanned page: read it with the text recognition built into macOS, or Tesseract in Docker."""
    if sys.platform != "darwin":
        found = page.get_textpage_ocr(language="eng+hin+mar", dpi=200, full=True)
        blocks = [[(" ".join("".join(s["text"] for s in l["spans"]).split()), l["bbox"]) for l in b["lines"]]
                  for b in page.get_text("dict", textpage=found)["blocks"] if b["type"] == 0]
        return [Block(lines, "text") for b in blocks if (lines := [l for l in b if l[0]])]

    from ocrmac import ocrmac
    from PIL import Image

    image = Image.open(io.BytesIO(page.get_pixmap(dpi=200).tobytes("png")))
    w, h = page.rect.width, page.rect.height
    out = []
    for text, _, (x, y, bw, bh) in ocrmac.OCR(image).recognize():
        rect = (x * w, (1 - y - bh) * h, (x + bw) * w, (1 - y) * h)  # Vision counts from the bottom
        if out:
            last = out[-1].lines[-1][1]
            height = rect[3] - rect[1]
            if abs(rect[1] - last[3]) < height * 0.7 and abs(rect[0] - last[0]) < height * 3:
                out[-1].lines.append((text, rect))
                continue
        out.append(Block([(text, rect)], "text"))
    return out


def _margin_key(block: Block, height: float):
    top, bottom = block.lines[0][1][1], block.lines[-1][1][3]
    if bottom < height * 0.08 or top > height * 0.92:
        return re.sub(r"\d+", "#", block.text), round(top / 4)
    return None


def _repeated_margins(pages, sizes) -> set:
    """Running headers, footers and page numbers."""
    counts = Counter(_margin_key(b, sizes[n][1]) for n, blocks in enumerate(pages) for b in blocks)
    counts.pop(None, None)
    return {k for k, c in counts.items() if c >= 3}


def _join_short(blocks: list[Block]) -> list[Block]:
    out = []
    for b in blocks:
        last = out[-1] if out else None
        if (last and b.kind == last.kind and len(last.text) + len(b.text) <= JOIN.get(b.kind, 0)
                and not any(DRAWN_WITH_LETTERS.search(x.text) for x in (last, b) if b.kind == "code")):
            text, rect = last.lines[-1]
            last.lines = [*last.lines[:-1], (text + "\n", rect), *b.lines]
        else:
            out.append(b)
    return out


def _split(block: Block):
    if block.kind in ("code", "table", "diagram"):
        yield "\n".join(t for t, _ in block.lines), [r for _, r in block.lines]
        return

    pieces, start = [], 0
    text = block.text
    for m in SENTENCE_END.finditer(text):
        pieces.append((start, m.start()))
        start = m.end()
    pieces.append((start, len(text)))

    merged = [pieces[0]]
    for a, b in pieces[1:]:
        if b - merged[-1][0] <= MAX_CHARS:
            merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))

    for a, b in merged:
        rects, pos = [], 0
        for t, (x0, y0, x1, y1) in block.lines:
            lo, hi = max(a, pos), min(b, pos + len(t))
            if hi > lo:
                per_char = (x1 - x0) / len(t)
                rects.append((x0 + (lo - pos) * per_char, y0, x0 + (hi - pos) * per_char, y1))
            pos += len(t) + 1
        yield text[a:b], rects


def page_words(page, chunks: dict[int, dict]) -> list[list]:
    """Every word on a page: [x0, y0, x1, y1, word, part, start, end], with start and end in the text of that part.

    Part or start is -1 for a word that belongs to none. `chunks` holds the parts on this page by number.
    """
    found = page.get_text("words")
    if sum(len(w[4]) for w in found) < 20:
        found = _ocr_words(page)
    w, h = page.rect.width, page.rect.height

    def part_at(word) -> int:
        x, y = (word[0] + word[2]) / 2 / w, (word[1] + word[3]) / 2 / h
        return next((i for i, c in chunks.items() if any(r[0] <= x <= r[2] and r[1] <= y <= r[3] for r in c["rects"])), -1)

    used, reached = set(), Counter()

    def find(words: list[str], part: int, near: int) -> int:
        """Where these words stand in the part: just after the last ones, or anywhere if a table or diagram jumps about."""
        pattern = re.compile(r"(?<!\S)" + r"\s+".join(map(re.escape, words)) + r"(?!\S)")
        hits = [m for m in pattern.finditer(chunks[part]["text"]) if (part, m.start()) not in used]
        ahead = [m for m in hits if 0 <= m.start() - reached[part] <= near]
        if not (hit := next(iter(ahead or (hits if len(words) > 1 else [])), None)):
            return -1
        used.add((part, hit.start()))
        reached[part] = hit.end()
        return hit.start()

    out = []
    for (_, _, part), run in groupby(((word, part_at(word)) for word in found), key=lambda x: (x[0][5], x[0][6], x[1])):
        line = [word for word, _ in run]
        texts = [word[4] for word in line]
        start = find(texts, part, 400) if part >= 0 else -1
        for k, (x0, y0, x1, y1, text, *_) in enumerate(line):
            if start >= 0:  # the whole line was found, so its words follow each other
                at = start = chunks[part]["text"].index(text, start)
                start += len(text)
            else:
                at = find([text], part, 80) if part >= 0 and len(line) > 1 else -1
            out.append([round(x0 / w, 4), round(y0 / h, 4), round(x1 / w, 4), round(y1 / h, 4), text, part, at, at + len(text) if at >= 0 else -1])
    return out


def _ocr_words(page) -> list[tuple]:
    if sys.platform != "darwin":
        return page.get_text("words", textpage=page.get_textpage_ocr(language="eng+hin+mar", dpi=200, full=True))
    out = []  # the Mac gives whole lines, so share each line out by letters
    for b, block in enumerate(_ocr(page)):
        for n, (text, (x0, y0, x1, y1)) in enumerate(block.lines):
            letter = (x1 - x0) / len(text)
            out += [(x0 + m.start() * letter, y0, x0 + m.end() * letter, y1, m.group(), b, n) for m in re.finditer(r"\S+", text)]
    return out
