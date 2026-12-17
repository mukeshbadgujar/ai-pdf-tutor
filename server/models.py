"""The AI models, best first. LangChain's fallback middleware moves down the list when one cannot answer.

A model that hits its limit rests for a while. Until then it is skipped at once, and afterwards it is first choice again.
"""

import os
import time
from pathlib import Path

import openai
from dotenv import load_dotenv
from langchain_openai import ChatOpenAI

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DATA.mkdir(exist_ok=True)
load_dotenv(ROOT / ".env")

FIRST_REST, LONGEST_REST = 60, 15 * 60  # seconds; doubles each time the model is still not ready
TIRED = (openai.RateLimitError, openai.APIConnectionError, openai.InternalServerError)  # a timeout is a connection error
resting: dict[str, tuple[float, float]] = {}  # model name: (ready at, how long it rested)


class Resting(Exception):
    """This model is waiting for its limit to pass."""


class CannotSee(Exception):
    """This model only reads text, and the question is about a diagram."""


class HostedModel(ChatOpenAI):
    async def _agenerate(self, *args, **kwargs):
        ready, rested = resting.get(self.name, (0, 0))
        if time.monotonic() < ready:
            raise Resting(self.name)
        try:
            result = await super()._agenerate(*args, **kwargs)
        except TIRED as e:
            try:
                asked = float(e.response.headers["retry-after"])
            except (AttributeError, KeyError, ValueError):  # most do not say how long
                asked = 0
            rest = min(asked or max(FIRST_REST, rested * 2), LONGEST_REST)
            resting[self.name] = (time.monotonic() + rest, 0 if asked else rest)
            print(f"AI: {self.name} rests for {rest:.0f}s ({type(e).__name__})", flush=True)
            raise
        resting.pop(self.name, None)
        return result


def chat_model(name: str, url: str, key: str, model: str, kind=HostedModel, **extra) -> ChatOpenAI:
    return kind(
        name=name, base_url=url, api_key=key, model=model,
        max_retries=0, **{"temperature": 0.4, "max_tokens": 2500, "timeout": 25, **extra},
    )


# These models think silently before answering unless told not to. That made tables take 40 seconds, with no gain.
NO_THINKING = {"chat_template_kwargs": {"enable_thinking": False}}
NVIDIA = "https://integrate.api.nvidia.com/v1"
CANNOT_SEE = {"nemotron-ultra", "local"}  # models that only read text

# NVIDIA counts the limit for each model separately, so when Qwen is used up, Nemotron still answers.
MODELS = []
nvidia, groq = os.environ.get("NVIDIA_API_KEY"), os.environ.get("GROQ_API_KEY")
cohere = os.environ.get("COHERE_API_KEY") or os.environ.get("cohere")
if nvidia:
    MODELS.append(chat_model("qwen", NVIDIA, nvidia, os.environ.get("NVIDIA_MODEL") or "qwen/qwen4-35b-a3b", extra_body=NO_THINKING))
    MODELS.append(chat_model("nemotron-ultra", NVIDIA, nvidia, "nvidia/nemotron-3-ultra-550b-a55b", extra_body=NO_THINKING))
if groq:
    MODELS.append(chat_model("groq", "https://api.groq.com/openai/v1", groq, os.environ.get("GROQ_MODEL") or "qwen/qwen3.8-27b",
                             max_tokens=1200))  # counts towards its small limit per minute
if cohere:
    MODELS.append(chat_model("cohere", "https://api.cohere.ai/compatibility/v1", cohere, "command-a-plus-05-2026",
                             disabled_params={"parallel_tool_calls": None, "tool_choice": None}))
if nvidia:
    MODELS.append(chat_model("nemotron-super", NVIDIA, nvidia, "nvidia/nemotron-3.5-super-vl-120b-a12b", extra_body=NO_THINKING))
# Started on the Mac by start.command, because Docker cannot use the Apple GPU. Loads on first use, and never rests.
MODELS.append(chat_model(
    "local", os.environ.get("LOCAL_URL") or "http://127.0.0.1:8421/v1", "local",
    os.environ.get("LOCAL_MODEL") or "mlx-community/gemma-4-e4b-it-4bit", kind=ChatOpenAI,
    timeout=120, temperature=0.2, extra_body=NO_THINKING,
))
