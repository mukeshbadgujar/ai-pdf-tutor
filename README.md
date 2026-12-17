# Tutor

Reads your notes aloud, explains each part, and answers questions while you listen. Runs on this Mac, for one person, no login.

**Start:** double-click `start.command`. It starts the app in Docker, opens http://127.0.0.1:8420, and keeps the backup AI model ready in that window.

Keep the window open while you study: if the free online AI hits a limit or the internet drops, the tutor switches to the backup by itself, and goes back when the online AI works again. Closing the window only turns off the backup.

| Command | Does |
|---|---|
| `docker compose logs -f` | Live logs (Ctrl+C stops watching, not the app) |
| `docker compose ps` | Is it running? |
| `docker compose restart` | Restart |
| `docker compose up -d` | Apply a change to `.env` |
| `docker compose down` | Stop. Your notes and progress stay |

It also appears in Docker Desktop as `tutor`, and starts again whenever Docker starts.

| Key | Does |
|---|---|
| Space | Play / pause |
| ← → | Previous / next part |
| R | Repeat |
| M | Ask by voice |
| Q | Type a question |
| T | Show or hide the topics |
| + − 0 | Zoom in, out, fit (or pinch) |

A question and its whole answer are taught as one lesson, paragraph by paragraph: the tutor always sees the full section, and carries its examples from one part to the next.

Click anything on the page, or a topic on the left, to jump there. On a table that is already selected, click a row to hear only that row.

A diagram is one part. The AI gets a picture of it and explains it step by step, following the arrows. The local backup cannot see pictures, so it only explains the idea, and that version is not saved.

The tutor notes what you find hard (`data/memory.sqlite`) and uses it in later explanations. See or remove the notes under "My notes".

## What runs where

| Part | Uses | Cost | Leaves this Mac? |
|---|---|---|---|
| Explanations and answers | NVIDIA free API, Qwen 35B | Free | Yes: the part (a picture of it for diagrams), its topic so far, your learning notes, and for questions your recent questions and matching places in the document |
| First backup | Groq free API, Qwen 27B (about 100 requests a day) | Free | Yes, the same |
| Last backup, works offline | Gemma 4 E4B, local (MLX) | Free | No |
| Scanned pages | Tesseract | Free | No |
| Voice | Microsoft Edge voices (`edge-tts`) | Free | Yes, the text being spoken |
| Voice questions | Browser speech recognition | Free | Depends on the browser (Chrome sends audio to Google) |

Without internet, the voice falls back to the one built into the browser.

To keep notes on this Mac, remove the two API keys from `.env` and start again with `start.command`: the local model then does everything. The spoken text still goes to the voice service.

## How it is built

| Job | Framework |
|---|---|
| The tutor: skills, search in the document, conversation | Deep Agents |
| Explain, check, redo if it sounds wrong, save | LangGraph |
| Next model when one fails, call limit, picture input | LangChain middleware |
| Notes about what you find hard | LangMem |

How the tutor teaches is written in plain text in `server/skills/*/SKILL.md`. Edit those files to change its style, then rebuild. Two are adapted from open source, with their licences beside them:

- `ai-tutor` from [ShawhinT/ai-tutor-skill](https://github.com/ShawhinT/ai-tutor-skill) (Apache-2.0)
- `explain-code` from [Lokesh-102214/algoxai](https://github.com/Lokesh-102214/algoxai) (MIT)

## Code

- `server/extract.py`: document to parts with page positions, diagrams and topics
- `server/models.py`: the AI models, best first
- `server/tutor.py`: the tutor agent, its tools and its memory
- `server/lesson.py`: how one part gets explained and checked
- `server/app.py`: web API and voice
- `web/src/Reader.tsx`: the lesson (playback, interruptions, questions); `Contents.tsx`: the topics
- `data/`: documents, conversations, memory, saved explanations (`lessons.sqlite`), voice and the local model. `data/audio` can be deleted any time; delete `lessons.sqlite` only while the app is stopped.

After changing code, run `docker compose up -d --build`. Tests: `uv run pytest`.
