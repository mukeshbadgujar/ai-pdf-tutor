"""One picture per explanation. The model fills in a small form; AntV Infographic draws it in the browser.

Models are good at saying what belongs in a picture and bad at placing it, so they never choose positions.
"""

import base64
import hashlib
import re
from typing import Literal, TypedDict, get_args

from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.types import CachePolicy
from pydantic import BaseModel, Field, field_validator, model_validator

from .models import CANNOT_SEE, MODELS, CannotSee, Resting
from .tutor import SCRIPT, SKILLS, Lesson

SKILL = (SKILLS / "draw-it" / "SKILL.md").read_text().split("---", 2)[2].strip()
Icon = Literal[
    "user", "users", "robot", "brain", "document", "search", "database", "tool", "gear", "code", "question", "check",
    "cross", "warning", "shield", "clock", "repeat", "split", "merge", "start", "stop", "message", "key", "lock", "star",
    "target", "idea", "list", "box", "chart", "money", "cloud", "link", "save", "eye", "pencil",
]


class Item(BaseModel):
    id: str = Field(description="a, b, c, ...")
    label: str = Field(description="1 to 4 words")
    note: str = Field(description="3 to 7 words: what it does or why it matters")
    icon: Icon = "box"
    sentence: int = Field(description="number of the sentence where the voice first talks about this")
    group: str = Field("", description="compare only: the name of the side this belongs to")
    value: float | None = Field(None, description="numbers only: the amount")

    @field_validator("icon", mode="before")
    @classmethod
    def known_icon(cls, name):
        return name if name in get_args(Icon) else "box"  # models like to invent icons


class Link(BaseModel):
    source: str = Field(description="id of an item")
    target: str = Field(description="id of an item")
    label: str = Field("", description="1 to 3 words, or empty")


class Visual(BaseModel):
    """One simple picture of the explanation."""
    kind: Literal["flow", "steps", "cycle", "compare", "parts", "numbers"]
    title: str
    items: list[Item] = Field(min_length=2, max_length=9)
    links: list[Link] = []

    @model_validator(mode="after")
    def can_be_drawn(self):
        """Repair what can be repaired: a plainer picture is better than none."""
        ids = [i.id for i in self.items]
        if len(set(ids)) < len(ids):
            raise ValueError("every item needs its own id")
        if any(len(i.label) > 45 for i in self.items):
            raise ValueError("labels must be 1 to 4 words")
        self.links = [k for k in self.links if k.source in ids and k.target in ids and k.source != k.target]
        if self.kind == "flow":
            joined = {x for k in self.links for x in (k.source, k.target)}
            self.items = [i for i in self.items if i.id in joined] or self.items
            if not joined:
                self.kind = "steps"
        names = {i.group for i in self.items}
        if self.kind == "compare" and (len(names) != 2 or any(re.match(r"(side|group|left|right)\b|$", n, re.I) for n in names)):
            self.kind = "parts"
        if self.kind == "numbers" and any(i.value is None for i in self.items):
            self.kind = "parts"
        return self


def sentences(text: str) -> list[tuple[int, str]]:
    """Each sentence with the place in the text where it starts."""
    return [(m.start(), m.group().strip()) for m in re.finditer(r"\S.*?(?:[।.?!]+[\"”’]?(?=\s|$)|$)", text, re.M) if re.search(r"\w", m.group())]


class State(TypedDict, total=False):
    key: str
    text: str
    visual: dict


def build_visual(cache):
    drawers = [m.with_structured_output(Visual, method="function_calling") for m in MODELS]

    async def draw(state: State, runtime: Runtime[Lesson]) -> State:
        lesson, said = runtime.context, sentences(state["text"])
        numbered = "\n".join(f"{n}. {s}" for n, (_, s) in enumerate(said, 1))
        content = [{"type": "text", "text":
                    f"Topic: {lesson.topic}\n\nThe part of the document:\n<<<\n{lesson.chunk['text'][:3000]}\n>>>\n\n"
                    f"What the voice says, sentence by sentence:\n<<<\n{numbered}\n>>>\n\n"
                    f"Draw one picture for it{', a flow that redraws the diagram shown' if lesson.picture else ''}. Write its words in {SCRIPT[lesson.lang]}, with technical and English words kept in Latin letters, also in the title."}]
        seen = [*content, {"type": "image_url", "image_url": {
            "url": "data:image/png;base64," + base64.b64encode(lesson.picture).decode()}}] if lesson.picture else content
        error = CannotSee("No model that can see is available")
        for model, drawer in zip(MODELS, drawers):
            if lesson.picture and model.name in CANNOT_SEE:
                continue
            messages = [SystemMessage(SKILL), HumanMessage(seen)]
            for _ in range(2):
                try:
                    drawn = (await drawer.ainvoke(messages)).model_dump()
                except Resting as e:
                    error = e
                    break
                except Exception as e:
                    print(f"Picture: {model.name} failed, {type(e).__name__} {str(e)[:120]}", flush=True)
                    error = e
                    if not isinstance(e, ValueError):
                        break  # not the model's answer but the connection or a limit, so ask the next model
                    messages = [*messages, HumanMessage(f"That could not be drawn: {str(e)[:300]}. Try again.")]
                    continue
                for item in drawn["items"]:
                    item["at"] = said[min(max(item.pop("sentence"), 1), len(said)) - 1][0]
                return {"visual": drawn}
        raise error

    return (
        StateGraph(State, context_schema=Lesson)
        .add_node("draw", draw, cache_policy=CachePolicy(key_func=lambda s: s["key"]))
        .add_edge(START, "draw").add_edge("draw", END).compile(cache=cache)
    )


def visual_key(lesson: Lesson, text: str) -> str:
    return "visual" + hashlib.sha256(f"{SKILL}\0{lesson.lang}\0{lesson.chunk['text']}\0{text}".encode()).hexdigest()
