"""Which sentence on the page each spoken sentence is about, so the page can point at it like a teacher's finger.

A small model on this computer compares the meaning, across languages. It takes a moment and uses no AI requests,
so those are left for the explanations.
"""

import re
from functools import lru_cache

import numpy as np
from fastembed import TextEmbedding

from .models import DATA
from .visual import sentences

MOVE = 0.06  # how much better another line must fit before the finger leaves this one
UNSURE = 0.3  # below this the sentence is about nothing on the page


@lru_cache(1)
def embedder() -> TextEmbedding:
    """220 MB, downloaded once to data/meaning."""
    for offline in (True, False):
        try:
            return TextEmbedding("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
                                 cache_dir=str(DATA / "meaning"), local_files_only=offline)
        except Exception:
            if not offline:
                raise


def embed(texts: list[str]) -> np.ndarray:
    found = np.array(list(embedder().embed(texts)))
    return found / np.linalg.norm(found, axis=1, keepdims=True)


def page_lines(chunk: dict) -> list[tuple[int, str]]:
    """What can be pointed at: sentences, or the rows of a table, code or a diagram."""
    if chunk["kind"] == "text":
        return sentences(chunk["text"])
    return [(m.start(), m.group()) for m in re.finditer(r"\S[^\n]*", chunk["text"]) if re.search(r"\w", m.group())]


def point(chunk: dict, explanation: str) -> list[dict]:
    """For each spoken sentence: where it starts, and the range of the part's text it is about."""
    said, lines = sentences(explanation), page_lines(chunk)
    if len(lines) < 2 or not said:
        return []
    likeness = embed([s for _, s in said]) @ embed([s for _, s in lines]).T

    # The best path through all sentences together (Viterbi), because a teacher does not jump about.
    move = np.full((len(lines), len(lines)), -MOVE)
    np.fill_diagonal(move, 0)
    best, came_from = likeness[0], []
    for row in likeness[1:]:
        options = best[:, None] + move
        came_from.append(options.argmax(0))
        best = options.max(0) + row
    path = [int(best.argmax())]
    for step in reversed(came_from):
        path.append(int(step[path[-1]]))

    out = []
    for (at, _), row, n in zip(said, likeness, reversed(path)):
        start, text = lines[n]
        out.append({"at": at, "range": [start, start + len(text)] if row.max() >= UNSURE else None})
    return out
