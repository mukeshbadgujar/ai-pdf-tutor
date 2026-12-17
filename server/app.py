"""Personal PDF tutor: reads a document aloud, explains it, answers questions.

This file is only the web API. The teaching lives in lesson.py (LangGraph) and tutor.py (Deep Agent).
"""

import asyncio
import hashlib
import json
import os
import re
import shutil
import threading
from contextlib import asynccontextmanager
from pathlib import Path

import edge_tts
import pymupdf
from fastapi import FastAPI, HTTPException, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from langgraph.cache.sqlite import SqliteCache
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.store.sqlite.aio import AsyncSqliteStore
from pydantic import BaseModel, Field

from . import pointing
from . import tutor as tutoring
from .extract import VERSION, extract, page_words, to_pdf
from .lesson import NOT_SEEN, Unseen, build_lesson, cache_key, plain, redo_bad_answers
from .models import DATA, ROOT, CannotSee
from .visual import build_visual, visual_key
from .tutor import LANGUAGE_SKILL, LANGUAGES, SCRIPT, Lesson

DOCS, AUDIO = DATA / "docs", DATA / "audio"
for d in (DOCS, AUDIO):
    d.mkdir(parents=True, exist_ok=True)
TYPES = {"pdf", "docx", "pptx", "epub", "txt", "md", "png", "jpg", "jpeg"}

pdf_lock = threading.Lock()  # MuPDF is not thread safe
in_flight: dict[str, asyncio.Lock] = {}
memory_lock = asyncio.Lock()
background: set[asyncio.Task] = set()  # asyncio forgets tasks nobody holds


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with (
        AsyncSqliteSaver.from_conn_string(str(DATA / "conversations.sqlite")) as checkpointer,
        AsyncSqliteStore.from_conn_string(str(DATA / "memory.sqlite")) as store,
    ):
        await store.setup()
        old = DATA / "memory.json"  # notes from before LangMem
        if old.exists():
            for note in json.loads(old.read_text()):
                await tutoring.add_note(store, note)
            old.rename(DATA / "memory.imported.json")
        app.state.checkpointer = checkpointer
        app.state.store = store
        app.state.tutor = tutoring.build_tutor(checkpointer, store, check=redo_bad_answers)
        app.state.memory = tutoring.build_memory(store)
        # Explanations do not belong to the conversation, so this tutor has no checkpointer.
        app.state.lesson = build_lesson(tutoring.build_tutor(store=store), SqliteCache(path=str(DATA / "lessons.sqlite")))
        app.state.visual = build_visual(SqliteCache(path=str(DATA / "lessons.sqlite")))
        yield


app = FastAPI(lifespan=lifespan)


def refresh_saved_docs():
    """Read documents again if they were saved by an older version of the extractor."""
    for path in DOCS.glob("*/doc.json"):
        doc = json.loads(path.read_text())
        if doc.get("version") != VERSION:
            saved = path.stat()
            path.write_text(json.dumps({**doc, **extract((path.parent / "doc.pdf").read_bytes())}))
            os.utime(path, (saved.st_atime, saved.st_mtime))  # keeps the list order


refresh_saved_docs()


def load(doc_id: str) -> dict:
    path = DOCS / doc_id / "doc.json"
    if not re.fullmatch(r"[0-9a-f]{16}", doc_id) or not path.exists():
        raise HTTPException(404, "Document not found")
    return json.loads(path.read_text())


def digest(*parts: str) -> str:
    return hashlib.sha256("\0".join(parts).encode()).hexdigest()[:32]


@app.get("/api/docs")
def list_docs():
    files = sorted(DOCS.glob("*/doc.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    docs = [json.loads(p.read_text()) for p in files]
    return [{"id": d["id"], "title": d["title"], "pages": len(d["pages"]), "chunks": len(d["chunks"])} for d in docs]


@app.post("/api/docs")
def add_doc(file: UploadFile):
    name = Path(file.filename or "document")
    ext = name.suffix.lower().lstrip(".")
    if ext not in TYPES:
        raise HTTPException(400, f"Can't open .{ext} files. Use: {', '.join(sorted(TYPES))}.")
    data = file.file.read()
    doc_id = hashlib.sha256(data).hexdigest()[:16]
    folder = DOCS / doc_id
    if not (folder / "doc.json").exists():
        try:
            with pdf_lock:
                pdf = to_pdf(data, ext)
                doc = extract(pdf)
        except Exception as e:
            raise HTTPException(400, f"Couldn't read this file: {e}")
        if not doc["chunks"]:
            raise HTTPException(400, "No readable text found in this file.")
        folder.mkdir(exist_ok=True)
        (folder / "doc.pdf").write_bytes(pdf)
        title = re.sub(r"[_\s]+", " ", name.stem).strip()
        (folder / "doc.json").write_text(json.dumps({"id": doc_id, "title": title, **doc}))
    return {"id": doc_id}


@app.get("/api/docs/{doc_id}")
def get_doc(doc_id: str):
    return load(doc_id)


@app.delete("/api/docs/{doc_id}", status_code=204)
async def delete_doc(doc_id: str):
    load(doc_id)
    shutil.rmtree(DOCS / doc_id)
    for lang in LANGUAGES:
        await app.state.checkpointer.adelete_thread(f"{doc_id}:{lang}")
        for item in await app.state.store.asearch(("said", doc_id, lang), limit=10_000):
            await app.state.store.adelete(item.namespace, item.key)


@app.get("/api/docs/{doc_id}/pages/{n}.png")
def page_image(doc_id: str, n: int, large: bool = False):
    if not 0 <= n < len(load(doc_id)["pages"]):
        raise HTTPException(404, "Page not found")
    with pdf_lock, pymupdf.open(DOCS / doc_id / "doc.pdf") as pdf:
        png = pdf[n].get_pixmap(dpi=360 if large else 200).tobytes("png")
    return Response(png, media_type="image/png", headers={"Cache-Control": "max-age=31536000, immutable"})


@app.get("/api/docs/{doc_id}/pages/{n}/words")
def words_on_page(doc_id: str, n: int):
    """The words with their places. Saved, because a scanned page takes a few seconds to read."""
    doc = load(doc_id)
    if not 0 <= n < len(doc["pages"]):
        raise HTTPException(404, "Page not found")
    path = DOCS / doc_id / f"words{VERSION}-{n}.json"
    if not path.exists():
        with pdf_lock, pymupdf.open(DOCS / doc_id / "doc.pdf") as pdf:
            words = page_words(pdf[n], {i: c for i, c in enumerate(doc["chunks"]) if c["page"] == n})
        path.write_text(json.dumps(words, ensure_ascii=False))
    return FileResponse(path, media_type="application/json")


def get_chunk(doc: dict, i: int) -> dict:
    if not 0 <= i < len(doc["chunks"]):
        raise HTTPException(404, "Section not found")
    return doc["chunks"][i]


@app.get("/api/memory")
async def get_memory():
    return await tutoring.notes(app.state.store)


@app.delete("/api/memory", status_code=204)
async def forget(note: str):
    async with memory_lock:
        await tutoring.forget(app.state.store, note)


def crop(doc: dict, chunk: dict) -> bytes:
    """A picture of one part of a page, about 1100 pixels on its longest side."""
    w, h = doc["pages"][chunk["page"]]
    rects = chunk["rects"]
    area = pymupdf.Rect(min(r[0] for r in rects) * w, min(r[1] for r in rects) * h,
                        max(r[2] for r in rects) * w, max(r[3] for r in rects) * h) + (-8, -8, 8, 8)
    with pdf_lock, pymupdf.open(DOCS / doc["id"] / "doc.pdf") as pdf:
        return pdf[chunk["page"]].get_pixmap(clip=area, dpi=int(min(300, 1100 * 72 / max(area.width, area.height)))).tobytes("png")


async def lesson_at(doc_id: str, part: int, lang: str) -> Lesson:
    doc = load(doc_id)
    chunk = get_chunk(doc, part)
    if lang not in LANGUAGES:
        raise HTTPException(400, "Unknown language")
    picture = await asyncio.to_thread(crop, doc, chunk) if chunk["kind"] == "diagram" else None
    lesson = Lesson(doc, part, lang, await tutoring.notes(app.state.store), picture)
    for i in lesson.section:
        if i < part and (said := await app.state.store.aget(("said", doc_id, lang), digest(doc["chunks"][i]["text"]))):
            lesson.said.append(said.value["text"])
    return lesson


NO_AI = "No AI could answer right now. Check the keys in .env and your internet. On a Mac, start.command turns on a backup model. Then press Play."


@app.get("/api/docs/{doc_id}/explain/{i}")
async def explain(doc_id: str, i: int, lang: str = "en"):
    lesson = await lesson_at(doc_id, i, lang)
    key = cache_key(lesson)
    async with in_flight.setdefault(key, asyncio.Lock()):  # prefetch and playback may ask together
        try:
            result = await app.state.lesson.ainvoke({"key": key}, context=lesson)
        except Unseen as e:
            return {"text": str(e), "keep": False}  # ask again next time
        except Exception as e:
            print(f"Explain failed: {type(e).__name__} {str(e)[:200]}", flush=True)
            raise HTTPException(503, NO_AI)
    await app.state.store.aput(("said", doc_id, lang), digest(lesson.chunk["text"]), {"text": result["text"]})
    return {"text": result["text"], "keep": True}


class Explained(BaseModel):
    text: str = Field(min_length=1, max_length=8000)  # the explanation being spoken, so the picture matches its words
    lang: str = "en"


@app.post("/api/docs/{doc_id}/visual/{i}")
async def visual(doc_id: str, i: int, said: Explained):
    lesson = await lesson_at(doc_id, i, said.lang)
    key = visual_key(lesson, said.text)
    async with in_flight.setdefault(key, asyncio.Lock()):
        try:
            return (await app.state.visual.ainvoke({"key": key, "text": said.text}, context=lesson))["visual"]
        except Exception as e:
            print(f"Picture failed: {type(e).__name__} {str(e)[:200]}", flush=True)
            raise HTTPException(503, "No picture for this part.")


@app.post("/api/docs/{doc_id}/point/{i}")
def point(doc_id: str, i: int, said: Explained):
    chunk = get_chunk(load(doc_id), i)
    try:
        return pointing.point(chunk, said.text)
    except Exception as e:
        print(f"Pointing failed: {type(e).__name__} {str(e)[:200]}", flush=True)
        raise HTTPException(503, "Could not match the explanation to the page.")


class Question(BaseModel):
    chunk: int
    question: str
    lang: str = "en"
    learn: bool = True  # whether this tells us something about the student


async def learn_from(lesson: Lesson, question: str, answer: str):
    """LangMem decides what is worth keeping, and updates or removes older notes."""
    async with memory_lock:
        for manager in app.state.memory:
            try:
                await manager.ainvoke({"messages": [
                    {"role": "user", "content": f"(Studying: {lesson.doc['title']} > {lesson.topic})\n{question}"},
                    {"role": "assistant", "content": answer},
                ]})
                print(f"Memory: {len(await tutoring.notes(app.state.store))} notes", flush=True)
                return
            except Exception as e:
                print(f"Memory: could not update, {type(e).__name__}", flush=True)


@app.post("/api/docs/{doc_id}/ask")
async def ask(doc_id: str, q: Question):
    lesson = await lesson_at(doc_id, q.chunk, q.lang)
    try:
        result = await app.state.tutor.ainvoke(
            {"messages": [("user", f"{q.question}\n\n(Answer in {SCRIPT[q.lang]}, whatever letters I typed in.)")],
             "pinned_skills": ["clear-a-doubt", *LANGUAGE_SKILL.get(q.lang, [])]},
            # One conversation per language, so that earlier replies do not pull the next one into the wrong script.
            {"configurable": {"thread_id": f"{doc_id}:{q.lang}"}},
            context=lesson,
        )
    except CannotSee:
        return Response(NOT_SEEN[q.lang], media_type="text/plain; charset=utf-8")
    except Exception as e:
        print(f"Answer failed: {type(e).__name__} {str(e)[:200]}", flush=True)
        raise HTTPException(503, NO_AI)
    answer = plain(result["messages"][-1].text)
    if q.learn:
        task = asyncio.create_task(learn_from(lesson, q.question, answer))
        background.add(task)
        task.add_done_callback(background.discard)
    return Response(answer, media_type="text/plain; charset=utf-8")


async def speak(text: str, voice: str) -> Path:
    """Make the audio, plus a list of [second, word] so the page can highlight along."""
    path = AUDIO / f"{digest(voice, text)}.mp3"
    words = path.with_suffix(".json")
    async with in_flight.setdefault(path.name, asyncio.Lock()):
        if not (path.exists() and words.exists()):
            audio, timings = b"", []
            try:
                async for part in edge_tts.Communicate(text, voice, boundary="WordBoundary").stream():
                    if part["type"] == "audio":
                        audio += part["data"]
                    elif part["type"] == "WordBoundary":
                        timings.append([round(part["offset"] / 1e7, 3), part["text"]])
            except Exception as e:
                raise HTTPException(503, f"Voice service unavailable: {type(e).__name__}")
            words.write_text(json.dumps(timings, ensure_ascii=False))
            path.write_bytes(audio)
    return path


FOREVER = {"Cache-Control": "max-age=31536000, immutable"}


@app.get("/api/speech")
async def speech(text: str, voice: str):
    return FileResponse(await speak(text, voice), media_type="audio/mpeg", headers=FOREVER)


@app.get("/api/speech/words")
async def speech_words(text: str, voice: str):
    path = await speak(text, voice)
    return FileResponse(path.with_suffix(".json"), media_type="application/json", headers=FOREVER)


if (ROOT / "web" / "dist").exists():
    app.mount("/", StaticFiles(directory=ROOT / "web" / "dist", html=True))
