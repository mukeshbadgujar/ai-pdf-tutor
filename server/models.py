"""The AI models, best first. LangChain's fallback middleware moves down the list when one fails."""

import os
from pathlib import Path

from dotenv import load_dotenv
from langchain_openai import ChatOpenAI

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DATA.mkdir(exist_ok=True)
load_dotenv(ROOT / ".env")


def chat_model(name: str, url: str, key: str, model: str, **extra) -> ChatOpenAI:
    return ChatOpenAI(
        name=name, base_url=url, api_key=key, model=model,
        temperature=0.4, max_retries=0, **{"max_tokens": 2500, "timeout": 25, **extra},
    )


# Qwen and Gemma think silently before answering unless told not to. That made tables take 40 seconds, with no gain.
NO_THINKING = {"chat_template_kwargs": {"enable_thinking": False}}

MODELS = []
if key := os.environ.get("NVIDIA_API_KEY"):
    MODELS.append(chat_model("nvidia", "https://integrate.api.nvidia.com/v1", key,
                             os.environ.get("NVIDIA_MODEL") or "qwen/qwen4-35b-a3b", extra_body=NO_THINKING))
if key := os.environ.get("GROQ_API_KEY"):
    MODELS.append(chat_model("groq", "https://api.groq.com/openai/v1", key,
                             os.environ.get("GROQ_MODEL") or "qwen/qwen3.8-27b",
                             max_tokens=1200))  # counts towards its small limit per minute
# Started on the Mac by start.command, because Docker cannot use the Apple GPU. Loads on first use.
MODELS.append(chat_model(
    "local", os.environ.get("LOCAL_URL") or "http://127.0.0.1:8421/v1", "local",
    os.environ.get("LOCAL_MODEL") or "mlx-community/gemma-4-e4b-it-4bit",
    timeout=120, extra_body=NO_THINKING,
))
