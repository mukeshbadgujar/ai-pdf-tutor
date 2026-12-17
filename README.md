# AI PDF Tutor

Reads your PDFs aloud, explains each part in English, Hinglish, Hindi or Marathi, draws a live picture of the idea, and answers your questions while you listen. It runs on your own computer, for one person, with no login. Everything it uses has a free plan.

## Set up and start

```bash
git clone https://github.com/mukeshbadgujar/ai-pdf-tutor.git
cd ai-pdf-tutor
./setup.sh
```

That is all. The script asks for a free AI key, installs what is missing, builds the app, starts it and opens http://127.0.0.1:8420. Drop a PDF there and press Play.

| | With Docker | Without Docker |
|---|---|---|
| Set up and start | `./setup.sh --docker` | `./setup.sh --local` |
| You need first | [Docker](https://www.docker.com/products/docker-desktop/) | Nothing: it brings its own Python, and Node.js if you have none |
| Start again later | `./start.command` | `./start.command` |
| Stop | `docker compose down` | Ctrl+C, or close the window |

Without an option, it uses Docker if you have it. You can run `./setup.sh` again at any time, for example after `git pull`: your keys, notes and progress stay.

**Free keys:** one is enough, and more give you more requests. Get them from [NVIDIA](https://build.nvidia.com) (best), [Groq](https://console.groq.com) or [Cohere](https://dashboard.cohere.com). They are kept in `.env`, which is never committed. To change one, edit `.env` and start again.

| Computer | Works |
|---|---|
| Mac with an Apple chip | Everything. Also without any key or internet, with a local model (about 5 GB, downloaded on first use) |
| Linux | Everything except the local model, so it needs a key |
| Windows | With Docker Desktop, see below. Not tested |

**Windows:** in PowerShell, inside the folder: `copy .env.example .env`, put a key in `.env`, then `docker compose up -d --build`, and open http://127.0.0.1:8420.

On a Mac, keep the `start.command` window open while you study. If the online AI hits a limit or the internet drops, the tutor switches to the local model by itself, and goes back when the online AI works again.

## Everyday use

With Docker:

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
| V | Show or hide the picture |
| 1 to 7 | Change the layout |
| + − 0 | Zoom in, out, fit (or pinch) |

A question and its whole answer are taught as one lesson, paragraph by paragraph: the tutor always sees the full section, and carries its examples from one part to the next.

**The page follows the voice.** While your notes are read, a yellow marker moves word by word on the page itself. While they are explained, it marks the sentence, table row, code line or diagram box being talked about. A small model inside the app finds that place by comparing meanings, so it is sometimes wrong; if it is not available, the whole part stays marked.

**Select and ask:** drag over any words on the page, or double-click one, then press "Explain this". The lesson goes on from where it was. Esc clears the selection.

Click anything on the page, or a topic on the left, to jump there. On a table that is already selected, click a row to hear only that row.

**Layout:** the Layout button at the top offers seven arrangements of the page, the picture and the words; your choice is remembered. Most show 4 lines of the explanation that follow the voice. Scroll to read ahead, and it returns to the spoken line by itself after a few seconds. "Tall page" and "Full text" show more. Voice, language and speed are behind the button at the end of the playback row.

If you leave the window for 5 minutes, the tutor pauses and waits for you at that word.

**Picture:** while the tutor explains, a picture of the idea builds itself next to the page. Each box appears when the voice names it, and the one being explained glows. The next part is explained, drawn and voiced while you listen to this one. If no picture can be drawn, the lesson simply goes on without it.

A diagram is one part. The AI gets a picture of it and explains it step by step, following the arrows. The local backup cannot see pictures and would guess the arrows, so it says so instead; press Repeat later to hear the diagram explained.

The tutor notes what you find hard (`data/memory.sqlite`) and uses it in later explanations. See or remove the notes under "My notes".

## What runs where

| Part | Uses | Cost | Leaves your computer? |
|---|---|---|---|
| 1. Explanations, answers, pictures | NVIDIA free API: Qwen 35B, then Nemotron 3 Ultra 550B | Free | Yes: the part (a picture of it for diagrams), its topic so far, your learning notes, and for questions your recent questions and matching places in the document |
| 2. When those are at their limit | Groq (Qwen 27B), Cohere (Command A+), NVIDIA Nemotron 3.5 Super | Free | Yes, the same |
| 3. Last, works offline | Gemma 4, local (MLX) | Free | No |
| Scanned pages | Tesseract | Free | No |
| Pointing at the sentence being explained | Multilingual MiniLM with [FastEmbed](https://github.com/qdrant/fastembed), downloaded once (220 MB) | Free | No |
| Voice | Microsoft Edge voices (`edge-tts`) | Free | Yes, the text being spoken |
| Voice questions | Browser speech recognition | Free | Depends on the browser (Chrome sends audio to Google) |

Without internet, the voice falls back to the one built into the browser.

To keep notes on your own computer (Mac with an Apple chip), remove the API keys from `.env` and start again with `start.command`: the local model then does everything. The spoken text still goes to the voice service.

**When a model reaches its limit** it rests for a minute, and longer each time it is still not ready (at most 15 minutes). Until then the next model answers at once. After the rest, the better model is used again by itself. The order is in `server/models.py`; `docker compose logs -f` shows which model answered.

## How it is built

| Job | Framework |
|---|---|
| The tutor: skills, search in the document, conversation | Deep Agents |
| Explain, check, redo if it sounds wrong, save | LangGraph |
| Next model when one fails, call limit, picture input | LangChain middleware |
| Notes about what you find hard | LangMem |
| Live pictures | The model fills in a small form (LangChain structured output), [dagre](https://github.com/dagrejs/dagre) places the boxes, [React Flow](https://github.com/xyflow/xyflow) draws and animates them in the browser |

How the tutor teaches is written in plain text in `server/skills/*/SKILL.md`. Edit those files to change its style, then rebuild. Two are adapted from open source, with their licences beside them:

- `ai-tutor` from [ShawhinT/ai-tutor-skill](https://github.com/ShawhinT/ai-tutor-skill) (Apache-2.0)
- `explain-code` from [Lokesh-102214/algoxai](https://github.com/Lokesh-102214/algoxai) (MIT)

## Code

- `server/extract.py`: document to parts with page positions, diagrams and topics
- `server/models.py`: the AI models, best first
- `server/tutor.py`: the tutor agent, its tools and its memory
- `server/lesson.py`: how one part gets explained and checked
- `server/visual.py`: what belongs in the picture of one explanation; `web/src/Picture.tsx`: where it goes and how it moves
- `server/pointing.py`: which sentence on the page each spoken sentence is about
- `server/app.py`: web API and voice
- `web/src/Reader.tsx`: the lesson (playback, interruptions, questions); `Page.tsx`: one page, its marker and selecting; `Contents.tsx`: the topics; `Layouts.tsx`: the layouts (sizes in `style.css`)
- `data/`: documents, conversations, memory, saved explanations (`lessons.sqlite`), voice and the local model. `data/audio` can be deleted any time; delete `lessons.sqlite` only while the app is stopped.

After changing code, run `./setup.sh` again. Tests: `uv run pytest`.

## Licence

Copyright (C) 2026 Mukesh Badgujar. [AGPL-3.0](LICENSE), with the credit term in [NOTICE](NOTICE).

| You want to | You may, if you |
|---|---|
| Study with it, change it, share it | Keep the licence and the credit "AI PDF Tutor by Mukesh Badgujar" with its link |
| Use it in a business, or offer it as a service | Do the same, and share your full source code under AGPL-3.0 |
| Use it in a closed product | Ask first: [open an issue](https://github.com/mukeshbadgujar/ai-pdf-tutor/issues) for separate permission |
