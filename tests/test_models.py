import asyncio

import httpx
import openai
import pytest
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI

from server import models


def test_model_rests_at_its_limit_and_comes_back(monkeypatch):
    now, calls, limited, wait = [1000.0], [], [True], {}

    async def answer(self, *args, **kwargs):
        calls.append(now[0])
        if limited[0]:
            response = httpx.Response(429, headers=wait, request=httpx.Request("POST", "http://x"))
            raise openai.RateLimitError("limit", response=response, body=None)
        return ChatResult(generations=[ChatGeneration(message=AIMessage("hello"))])

    monkeypatch.setattr(ChatOpenAI, "_agenerate", answer)
    monkeypatch.setattr(models.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(models, "resting", {})
    model = models.chat_model("test", "http://x", "k", "m")
    ask = lambda: asyncio.run(model.ainvoke("hi")).text

    with pytest.raises(openai.RateLimitError):
        ask()
    with pytest.raises(models.Resting):  # skipped without a request
        ask()
    now[0] += 61
    with pytest.raises(openai.RateLimitError):  # still not ready, so it rests twice as long
        ask()
    now[0] += 61
    with pytest.raises(models.Resting):
        ask()
    assert len(calls) == 2
    now[0] += 60
    limited[0] = False
    assert ask() == ask() == "hello"

    limited[0] = True
    wait["retry-after"] = "5"  # the service says how long
    with pytest.raises(openai.RateLimitError):
        ask()
    now[0] += 6
    limited[0] = False
    assert ask() == "hello"
