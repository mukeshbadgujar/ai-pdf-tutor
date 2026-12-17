"""How one part gets explained, as a LangGraph graph:

    teach ──> check ──> done
      ^          │
      └── redo ──┘   (with what was wrong, at most twice)

The whole run is cached on disk by LangGraph, so hearing a part again is instant and uses no quota.
"""

import hashlib
import re
from collections import Counter
from typing import TypedDict

from langchain.agents.middleware import wrap_model_call
from langchain_core.messages import HumanMessage
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.types import CachePolicy

from .models import CannotSee
from .tutor import LANGUAGE_SKILL, PROMPT, SCRIPT, SKILLS, Lesson

TEACHING_SKILL = {"code": "explain-code", "table": "explain-table", "diagram": "explain-diagram"}
MAX_TRIES = 3
DEVANAGARI = re.compile(r"[\u0900-\u097f]")
# Chinese, Japanese, Korean, Arabic, Cyrillic, and Indian scripts other than Devanagari
WRONG_SCRIPT = re.compile(r"[\u0400-\u04ff\u0600-\u06ff\u0980-\u0dff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]")


# English clauses inside Hindi, like "इससे they trust you more". Single English nouns are fine.
ENGLISH_GRAMMAR = re.compile(r"\b(?:they|them|their|you|your|we|is|are|was|were|will|it)\b", re.I)
QUOTED = re.compile(r"[\"“‘][^\"”’]*[\"”’]")


class Unseen(Exception):
    """No model that can see the diagram is available now. Say so instead of guessing, and do not keep it in the cache."""


NOT_SEEN = {
    "en": "This is a diagram. The AI that can see it is not available right now, and I will not guess where its arrows go. Look at it on the page, and press Repeat in a few minutes to hear it explained.",
    "hinglish": "Yeh ek diagram hai. Jo AI ise dekh sakta hai, woh abhi available nahi hai, aur main arrows ka andaaza nahi lagaunga. Abhi ise page par dekh lo, aur kuch minute baad Repeat dabao, tab main ise samjhaunga.",
    "hi": "यह एक diagram है। जो AI इसे देख सकता है, वह अभी उपलब्ध नहीं है, और मैं arrows का अंदाज़ा नहीं लगाऊँगा। अभी इसे page पर देख लो, और कुछ मिनट बाद Repeat दबाओ, तब मैं इसे समझाऊँगा।",
    "mr": "ही एक diagram आहे. जो AI ती पाहू शकतो, तो आत्ता उपलब्ध नाही, आणि मी arrows चा अंदाज लावणार नाही. आत्ता ती page वर बघ, आणि काही मिनिटांनी Repeat दाब, मग मी ती समजावून सांगेन.",
}


class State(TypedDict, total=False):
    key: str  # everything the explanation depends on
    text: str
    problem: str
    tries: int


def plain(text: str) -> str:
    """Some models write **bold** and `code` marks, which are only noise in subtitles."""
    return re.sub(r"\*\*|`", "", text).strip()


def repeats(text: str) -> bool:
    """A model sometimes gets stuck saying the same thing, or slips into another script. Never speak that."""
    words = text.split()
    phrases = Counter(zip(*(words[n:] for n in range(5))))
    return max(phrases.values(), default=0) >= 4 or bool(WRONG_SCRIPT.search(text))


def find_problem(text: str, lang: str, source: str = "") -> str:
    """Why this explanation should not be spoken, or an empty string. Quoting the source is fine."""
    if not text.strip():
        return "It was empty."
    if re.search(r"</?[a-z_]+>", text):
        return "It contained a tag like <this>. Write only what you would say aloud."
    if repeats(text):
        return "It repeated itself or used letters of another language. Say each thing once, in the right language."
    hindi_letters = len(DEVANAGARI.findall(text)) / len(text)
    if lang in ("hi", "mr") and hindi_letters < 0.2:
        return "Hindi and Marathi words must be in Devanagari, not in Latin letters."
    if lang in ("en", "hinglish") and hindi_letters > 0.05:
        return "Use only Latin letters, no Devanagari."
    if lang in ("hi", "mr") and len(found := [
            w for w in ENGLISH_GRAMMAR.findall(QUOTED.sub("", text)) if w.lower() not in source.lower().split()]) >= 2:
        return f"Whole phrases were left in English ({', '.join(found[:4])}). Keep only single technical words in English."
    if lang == "hi":
        # "लेता।" with no है / था is broken Hindi, except after नहीं or in an if-sentence.
        cut = [s for s in re.findall(r"[^।.?!]+[।.?!]", text)
               if re.search(r"(ता|ते|ती)\s*[।.]$", s) and not re.search(r"नहीं|अगर|\bतो\b|काश", s)]
        if cut:
            return f"These sentences are missing their helping verb (है, हूँ, था): {' / '.join(c.strip() for c in cut[:3])}"
    return ""


@wrap_model_call
async def redo_bad_answers(request, handler):
    """The same check for answers to questions. Bad tries never reach the saved conversation."""
    lesson = request.runtime.context
    for _ in range(MAX_TRIES):
        response = await handler(request)
        answer = response.result[-1]
        if answer.tool_calls or not (problem := find_problem(answer.text, lesson.lang, lesson.chunk["text"])):
            return response
        print(f"Check: {problem[:120]}", flush=True)
        request = request.override(messages=[*request.messages, HumanMessage(
            f"Your last try could not be used. {problem} Give only the answer itself, in {SCRIPT[lesson.lang]}.")])
    if not answer.text or repeats(answer.text):
        raise RuntimeError("no usable answer")  # the next model takes over
    return response


def place_in_section(lesson: Lesson) -> str:
    """Each part is explained on its own, so say what comes before and after it, or the thread is lost."""
    n, total = lesson.place()
    if total <= 1:
        return "This is the whole answer to its heading, so begin with what the heading or question is really asking."
    start = f"You have the whole section, and you teach it in {total} parts. This is part {n} of {total}. "
    if n == 1:
        return start + ("Begin with the big picture in one or two sentences: what the heading or question is really asking, "
                        "and the whole answer in short. Then explain this part. The later parts come next, so do not explain them yet.")
    middle = ("Carry on from what you already said, like one continuous talk, and explain only what this part adds to the whole "
              "answer. If you used an example before, take the same one further instead of starting a new one. Do not introduce the "
              "question again, do not sum up the earlier parts, and only refer to things you really said. ")
    if lesson.chunk["kind"] == "diagram":
        return start + "Link to what you already said in a few words, then walk through the whole diagram from its first box to its last."
    if n < total:
        return start + middle + "The later parts come next, so do not explain them yet."
    return start + middle + "Finish with one sentence that ties the whole answer together."


def build_lesson(tutor, cache):
    async def teach(state: State, runtime: Runtime[Lesson]) -> State:
        lesson = runtime.context
        kind = lesson.chunk["kind"]
        ask = {
            "code": "Explain this code to me. About 80 to 120 words.",
            "diagram": "Explain this diagram to me step by step, following the arrows. About 130 to 220 words.",
            "table": "Explain this whole table to me. About 120 to 180 words.",
        }.get(kind, f"I just heard this part read aloud. Help me really understand it. About {'120 to 190' if len(lesson.chunk['text']) > 450 else '70 to 120'} words.")
        ask += f" {place_in_section(lesson)} No greeting, no page numbers, no offer to explain more, and do not repeat what was covered before."
        ask += f"\n\n{'The words in the diagram, in no useful order' if kind == 'diagram' else 'The part'}:\n<<<\n{lesson.chunk['text']}\n>>>\n\nAnswer in {SCRIPT[lesson.lang]}."
        if state.get("problem"):
            ask += f"\n\nYour last try could not be used. {state['problem']}"
            if not repeats(state["text"]):  # seeing garbled text again makes the model copy it
                ask += f"\nExplain it again, properly:\n<<<\n{state['text'][:1500]}\n>>>"
        try:
            result = await tutor.ainvoke(
                {"messages": [("user", ask)],
                 "pinned_skills": [TEACHING_SKILL.get(kind, "ai-tutor"), *LANGUAGE_SKILL.get(lesson.lang, [])]},
                context=lesson,
            )
        except CannotSee:  # comes last, so every model that can see has failed
            raise Unseen(NOT_SEEN[lesson.lang])
        answer = result["messages"][-1]
        return {"text": plain(answer.text), "tries": state.get("tries", 0) + 1}

    def check(state: State, runtime: Runtime[Lesson]) -> State:
        problem = find_problem(state["text"], runtime.context.lang, runtime.context.chunk["text"])
        if not problem and len(state["text"].split()) < 20:  # "Let me check the instructions for this."
            problem = "That was not an explanation. Give the full explanation now."
        if problem:
            print(f"Check: {problem[:120]}", flush=True)
            if state["tries"] >= MAX_TRIES:
                if not state["text"] or repeats(state["text"]):
                    raise RuntimeError("no usable explanation")
                problem = ""  # clumsy wording is still better than no explanation
        return {"problem": problem}

    one_part = (
        StateGraph(State, context_schema=Lesson)
        .add_node("teach", teach)
        .add_node("check", check)
        .add_edge(START, "teach")
        .add_edge("teach", "check")
        .add_conditional_edges("check", lambda s: "teach" if s["problem"] else END, ["teach", END])
        .compile()
    )
    return (
        StateGraph(State, context_schema=Lesson)
        .add_node("explain", one_part, cache_policy=CachePolicy(key_func=lambda state: state["key"]))
        .add_edge(START, "explain")
        .add_edge("explain", END)
        .compile(cache=cache)
    )


VERSION = hashlib.sha256("".join([PROMPT, *(p.read_text() for p in sorted(SKILLS.glob("*/SKILL.md")))]).encode()).hexdigest()


def cache_key(lesson: Lesson) -> str:
    return hashlib.sha256(f"{VERSION}\0{lesson.describe()}\0{lesson.chunk['kind']}".encode()).hexdigest()
