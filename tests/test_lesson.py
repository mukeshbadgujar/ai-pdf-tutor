import asyncio
from types import SimpleNamespace as NS

import numpy as np
import pytest
from langgraph.cache.memory import InMemoryCache

from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import InMemorySaver

from server.lesson import build_lesson, cache_key, find_problem, redo_bad_answers, repeats
from server.visual import Visual, sentences
from server.tutor import LANGUAGE_SKILL, SKILLS, Lesson, build_tutor

DOC = {"id": "d", "title": "T", "chunks": [{"page": 0, "kind": "text", "text": "A token is a piece of text.", "path": ["1 Main", "1.1 Tokens"], "topic": 0}]}
GOOD = "देखो, model एक token चुनता है, और फिर उसे जोड़ देता है। मान लो उसने पहले एक शब्द लिखा, तो अगला शब्द वह उसी को देखकर चुनता है।"


class FakeTutor:
    def __init__(self, *replies):
        self.replies, self.asked = list(replies), []

    async def ainvoke(self, state, context):
        self.asked.append(state)
        return {"messages": [NS(text=self.replies.pop(0))]}


def explain(tutor, lang="hi", cache=None):
    lesson = Lesson(DOC, 0, lang, [])
    return asyncio.run(build_lesson(tutor, cache or InMemoryCache()).ainvoke({"key": cache_key(lesson)}, context=lesson))["text"]


def test_bad_explanation_is_redone_with_the_reason():
    tutor = FakeTutor("Model token chunta hai.", "पहले छोटे chunks लेता, अब topic-wise करता।", GOOD)
    assert explain(tutor) == GOOD
    assert "Devanagari" in tutor.asked[1]["messages"][0][1] and "helping verb" in tutor.asked[2]["messages"][0][1]
    assert tutor.asked[0]["pinned_skills"] == ["ai-tutor", "natural-hindi"]


def test_gives_up_instead_of_speaking_nonsense():
    with pytest.raises(RuntimeError):
        explain(FakeTutor(*["Paris की probability बयालीस प्रतिशत नहीं, " * 6] * 3))


def test_second_time_comes_from_the_cache():
    cache, tutor = InMemoryCache(), FakeTutor(GOOD)
    assert explain(tutor, cache=cache) == explain(tutor, cache=cache) == GOOD


def test_notes_about_the_student_change_the_explanation():
    assert cache_key(Lesson(DOC, 0, "hi", [])) != cache_key(Lesson(DOC, 0, "hi", ["Likes cricket examples."]))


def test_other_scripts_are_caught():
    assert all(repeats(t) for t in ("tracing, cost আর alerting आता है", "ठीक这样说 Paris"))


def test_normal_text_passes():
    assert not find_problem('दूसरा सवाल है, "तुम क्या अलग करते?" यानी एक गलती मानो।', "hi")
    assert not find_problem("Model को यह याद नहीं रहता। अगर वो याद रखता तो अच्छा होता।", "hi")
    assert not find_problem("Dekho, model ek token chunta hai.", "hinglish")
    assert not repeats("Model ko yaad nahi rehta, toh hum memory use karte hain. Naye facts nahi pata, toh hum RAG use karte hain. "
                       "Kaam nahi kar sakta, toh hum tools use karte hain. Format badalta hai, toh hum schema use karte hain.")


def test_every_pinned_skill_exists():
    for name in ["ai-tutor", "explain-code", "explain-table", "explain-diagram", "clear-a-doubt", *sum(LANGUAGE_SKILL.values(), [])]:
        assert f"name: {name}\n" in (SKILLS / name / "SKILL.md").read_text()


def test_english_clauses_in_hindi_are_caught():
    assert "English" in find_problem("साफ़ जवाब दो, इससे they trust you more.", "hi")
    assert not find_problem('वे पूछेंगे, "What was your role, and what would you change?" तब तुम अपना काम बताओ।', "hi")
    assert not find_problem("पहला box पूछता है, Do you know the steps? तो you हाँ बोलो।", "hi", "Do you know the steps")


def test_stray_tags_are_caught():
    assert "tag" in find_problem("<read_file>\nयह diagram एक रास्ता दिखाता है।", "hi")


def test_bad_answer_is_redone_and_never_saved():
    class Model(GenericFakeChatModel):
        model_name: str = "fake"

        def bind_tools(self, tools, **kwargs):
            return self

    model = Model(name="fake", messages=iter([AIMessage("The student is asking. They want what it is."), AIMessage(GOOD)]))
    tutor = build_tutor(InMemorySaver(), models=[model], check=redo_bad_answers)
    result = asyncio.run(tutor.ainvoke({"messages": [("user", "yeh kya hai?")], "pinned_skills": ["clear-a-doubt", "natural-hindi"]},
                                       {"configurable": {"thread_id": "1"}}, context=Lesson(DOC, 0, "hi", [])))
    assert [m.text for m in result["messages"] if m.type == "ai"] == [GOOD]


def test_tutor_knows_the_whole_answer_and_its_place_in_it():
    path = ["1 Main", "Q1 What is it?"]
    chunk = lambda kind, text, path: {"page": 0, "kind": kind, "text": text, "path": path, "topic": 0}
    doc = {"id": "d", "title": "T", "chunks": [
        chunk("heading", "1 Main", []), chunk("heading", "Q1 What is it?", path[:1]), chunk("text", "First paragraph.", path),
        chunk("heading", "Top question", path), chunk("text", "Second paragraph.", path), chunk("text", "Third paragraph.", path),
        chunk("heading", "Q2 Other?", path[:1]), chunk("text", "Other answer.", ["1 Main", "Q2 Other?"])]}
    middle = Lesson(doc, 4, "en", [])
    assert middle.place() == (2, 3)
    seen = middle.describe()
    assert all(t in seen for t in ("Q1 What is it?", "First paragraph.", "[ON SCREEN NOW] Second paragraph.", "Third paragraph."))
    assert "Other answer." not in seen
    assert Lesson(doc, 1, "en", []).section == middle.section
    assert Lesson(doc, 7, "en", []).place() == (1, 1)


def test_a_reply_that_explains_nothing_is_redone():
    tutor = FakeTutor("ठीक है, मैं अभी देखता हूँ।", GOOD)
    assert explain(tutor) == GOOD and "not an explanation" in tutor.asked[1]["messages"][0][1]


def test_picture_items_appear_with_their_sentence():
    text = "देखो, model एक token चुनता है। फिर उसे 3.5 बार जोड़ता है! क्यों? ताकि वाक्य बने।\n\nSo it ends."
    said = sentences(text)
    assert [s for _, s in said][1:3] == ["फिर उसे 3.5 बार जोड़ता है!", "क्यों?"] and len(said) == 5
    assert all(text[at:].startswith(s) for at, s in said)


def test_small_mistakes_in_a_picture_are_repaired():
    item = lambda id, **more: {"id": id, "label": "x", "note": "y", "icon": "box", "sentence": 1, **more}
    link = {"source": "a", "target": "b"}
    kind = lambda **v: Visual(title="t", **v).kind
    assert kind(kind="flow", items=[item("a"), item("b")], links=[link]) == "flow"
    assert kind(kind="flow", items=[item("a"), item("b")]) == "steps"
    assert kind(kind="compare", items=[item("a", group="RAG"), item("b", group="Fine-tuning")]) == "compare"
    assert kind(kind="compare", items=[item("a", group="Side 1"), item("b", group="Side 2")]) == "parts"
    assert kind(kind="numbers", items=[item("a", value=1), item("b")]) == "parts"
    loose = Visual(title="t", kind="flow", items=[item("a"), item("b"), item("c")], links=[link, {"source": "a", "target": "zz"}])
    assert [i.id for i in loose.items] == ["a", "b"] and len(loose.links) == 1
    assert Visual(title="t", kind="parts", items=[item("a", icon="spaceship"), item("b")]).items[0].icon == "box"
    with pytest.raises(ValueError):
        kind(kind="parts", items=[item("a"), item("a")])


def test_finger_points_at_the_sentence_being_explained(monkeypatch):
    from server import pointing

    topics = ("tool", "graph", "human")
    monkeypatch.setattr(pointing, "embed", lambda texts: np.array([[float(t in s.lower()) for t in topics] for s in texts]))
    chunk = {"kind": "text", "text": "Agents use tools. Graphs keep state. A human signs."}
    said = "Hello. A tool helps. A graph remembers. The human decides."
    found = pointing.point(chunk, said)
    assert [p["range"] and chunk["text"][slice(*p["range"])] for p in found] == [None, "Agents use tools.", "Graphs keep state.", "A human signs."]
    assert said[found[2]["at"]:].startswith("A graph")
    assert pointing.point({"kind": "text", "text": "Only one sentence."}, said) == []


def test_a_diagram_nobody_can_see_is_not_guessed():
    from server.lesson import NOT_SEEN, Unseen
    from server.models import CannotSee

    class Blind:
        async def ainvoke(self, state, context):
            raise CannotSee("local")

    with pytest.raises(Unseen) as e:
        explain(Blind(), lang="mr")
    assert str(e.value) == NOT_SEEN["mr"]
