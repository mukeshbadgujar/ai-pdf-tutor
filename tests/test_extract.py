import pymupdf

from server.extract import MAX_CHARS, extract, page_words, to_pdf


def make_pdf(pages=3):
    doc = pymupdf.open()
    for n in range(pages):
        p = doc.new_page()
        p.insert_text((400, 30), "My Course Notes", fontsize=8)
        p.insert_text((72, 100), "Big heading", fontsize=20)
        p.insert_textbox((72, 130, 500, 300), "This is a sentence about agents. " * 20, fontsize=11)
        p.insert_text((72, 400), "x = load(a)", fontname="cour", fontsize=10)
        p.insert_text((300, 820), str(n + 1), fontsize=9)
    return doc.tobytes()


def test_kinds_sizes_and_margins():
    d = extract(make_pdf())
    assert {c["kind"] for c in d["chunks"]} == {"heading", "text", "code"}
    texts = [c["text"] for c in d["chunks"]]
    assert "My Course Notes" not in texts and "1" not in texts
    assert all(len(c["text"]) <= MAX_CHARS for c in d["chunks"] if c["kind"] == "text")
    assert all(0 <= v <= 1 for c in d["chunks"] for r in c["rects"] for v in r)


def test_typed_diagram_is_a_diagram():
    doc = pymupdf.open()
    p = doc.new_page()
    p.insert_text((72, 60), "Some text before it that is long enough.", fontsize=11)
    p.insert_text((72, 100), "START --> model --> END", fontname="cour", fontsize=10)
    assert [c["kind"] for c in extract(doc.tobytes())["chunks"]] == ["text", "diagram"]


def test_splitting_loses_no_words():
    d = extract(make_pdf(1))
    body = " ".join(c["text"] for c in d["chunks"] if c["kind"] == "text")
    assert body.count("This is a sentence about agents.") == 20


def test_plain_text_becomes_pdf():
    d = extract(to_pdf("Hello from a text file about graphs.".encode(), "txt"))
    assert "Hello from a text file" in d["chunks"][0]["text"]


def test_scanned_page_is_ocred():
    src = pymupdf.open(stream=make_pdf(1), filetype="pdf")
    png = src[0].get_pixmap(dpi=200).tobytes("png")
    d = extract(to_pdf(png, "png"))
    assert "sentence about agents" in " ".join(c["text"] for c in d["chunks"])


def test_headings_above_a_part_are_known():
    doc = pymupdf.open()
    p = doc.new_page()
    y = 80
    for text, size in [("1 Main topic", 22), ("1.1 First point", 16), ("Body text about the first point. " * 2, 11),
                       ("1.2 Second point", 16), ("Body text about the second point. " * 2, 11),
                       ("2 Other topic", 22), ("Body text about another topic. " * 2, 11)]:
        p.insert_text((60, y), text, fontsize=size)
        y += 60
    chunks = extract(doc.tobytes())["chunks"]
    body = [c for c in chunks if c["kind"] == "text"]
    assert [c["path"] for c in body] == [["1 Main topic", "1.1 First point"], ["1 Main topic", "1.2 Second point"], ["2 Other topic"]]
    assert chunks[body[1]["topic"]]["text"] == "1 Main topic"


def test_outline_points_at_the_headings():
    d = extract(make_pdf(1))
    assert [(h["level"], h["title"], d["chunks"][h["part"]]["text"]) for h in d["outline"]] == [(0, "Big heading", "Big heading")]


def test_flowchart_is_one_part_and_boxes_are_not():
    doc = pymupdf.open()
    p = doc.new_page()
    p.insert_text((60, 60), "Text before the diagram, long enough to read aloud.", fontsize=11)
    for y, label in (100, "A step"), (200, "Known steps?"), (300, "Use a workflow"):
        p.draw_rect((200, y, 340, y + 40))
        p.insert_text((210, y + 25), label, fontsize=9)
    for y, label in (140, "yes"), (240, "no"):
        p.draw_line((270, y), (270, y + 55))
        p.draw_polyline([(266, y + 53), (274, y + 53), (270, y + 60), (266, y + 53)], fill=(0, 0, 0))
        p.insert_text((280, y + 30), label, fontsize=9)
    p.draw_rect((60, 400, 500, 450))
    p.insert_text((70, 425), "An ordinary note in a box after the diagram.", fontsize=11)
    chunks = extract(doc.tobytes())["chunks"]
    assert [c["kind"] for c in chunks] == ["text", "diagram", "text"]
    assert chunks[1]["text"].split("\n") == ["A step", "yes", "Known steps?", "no", "Use a workflow"]


def test_paragraph_stays_whole_and_list_lines_stay_together():
    doc = pymupdf.open()
    p = doc.new_page()
    p.insert_text((60, 60), "Q1 What is a super-step?", fontsize=18)
    p.insert_textbox((60, 90, 540, 260), "A super-step is one round of work in the graph. " * 14, fontsize=11)
    for n in range(4):
        p.insert_text((60, 300 + n * 40), f"{n + 1}. This is one short line of a list.", fontsize=11)
    parts = [c for c in extract(doc.tobytes())["chunks"] if c["kind"] == "text"]
    assert len(parts) == 2
    assert parts[0]["text"].count("super-step") == 14 and parts[1]["text"].count("short line") == 4


def test_words_know_their_place_in_the_part():
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_textbox((72, 72, 300, 300), "The cat sat on the mat. The dog ran to the cat and the cat ran away from the dog.", fontsize=12)
        pdf = doc.tobytes()
    chunks = dict(enumerate(extract(pdf)["chunks"]))
    with pymupdf.open(stream=pdf) as doc:
        words = page_words(doc[0], chunks)
    assert len(words) == 20
    assert all(chunks[part]["text"][a:b] == word for *_, word, part, a, b in words)
    assert [w[6] for w in words] == sorted({w[6] for w in words})  # in order, and no place used twice
