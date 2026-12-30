# Inkwell

A local writing studio for planning, drafting and revising long fiction. This edition builds on [Joshua Opel’s Inkwell](https://github.com/joshuaopel/inkwell) under the [MIT license](LICENSE). Open Home to configure models, write offline, import a manuscript or restore a database. Ollama is required only for local AI generation.

## Try a scene edit

1. Open a book. Drop UTF-8 text or Markdown files onto **Drop or choose chapter files** to create one chapter per file. Drop onto a chapter row or into the editor to append after confirmation.
2. In **Story Bible → World & relationship graph**, drag the background to pan, scroll to zoom, or use **Fit all**. **Focus** isolates a card and its direct connections. Drag one card onto another to create a link or preview a merge into the destination. Select a card and use **Connect to…** for the same actions without dragging.
3. In **Settings → Models by task**, choose a planner that supports tool calling (for example, your Qwen model) and a prose model that supports structured output (for example, Gemma). Both can use the same endpoint. The planner can list the manuscript, read a scene with neighboring words and look up Bible entries. Models without tool support use the existing JSON planning loop.
4. In **Write → Scenes**, split at the cursor, merge with the previous scene, or preview **Auto-detect scene breaks**. Select only the breaks to keep. Scene boundaries live beside the manuscript. **Split chapter at cursor** previews a change to the chapter list instead.
5. Highlight text before opening **Scenes** to lock it as a temporary edit target. The lock clears when the text changes. Adjust the 500–1,500 token range for this browser. A tilde marks estimates. **Count selected text** can use the optional server-side tokenizer configured by `INKWELL_TOKENIZER_URL`.
6. Enter instructions, use **Plan edit**, review the brief and choose **Preview revision**. A preview covers one unambiguous excerpt inside one scene, even when the planner can see several scenes. The app tolerates typographic quote, dash and spacing differences. Only **Accept** changes prose. Reopen **Scenes** to check affected summaries and downstream continuity. Under **Scene and paragraph notes**, draft a fresh summary and review it before **Save notes**.

## Run the published Docker image

Use [compose.registry.yaml](compose.registry.yaml) for a Docker Compose stack. Use [compose.yaml](compose.yaml) to build from the checkout. Choose one per data directory. The published image targets Linux on x86-64.

~~~sh
mkdir -p data/registry
docker compose -f compose.registry.yaml pull
docker compose -f compose.registry.yaml up -d --wait
~~~

Open [Inkwell on this computer](http://127.0.0.1:4323). The registry stack defaults to ./data/registry and port 4323 so a source build can run separately on 4322. To update, repeat both commands. Every push to main runs tests, starts a test container and publishes `ghcr.io/benhayashi/inkwell:latest` plus `sha-<full commit hash>`. To pin or roll back, set `INKWELL_TAG` in .env and repeat both commands. Keep a database export before switching versions. If GHCR requires sign-in, use `docker login ghcr.io` with an account that can read the package and a token with read:packages permission.

Copy [.env.example](.env.example) to .env for overrides. Use an absolute writable directory for INKWELL_DATA when deploying through a stack manager. The default bind address is loopback. Inkwell has no account or login screen. Keep it on a trusted machine. Do not expose port 4321 directly to the internet.

### Network model server in Settings

Open **Settings → Model & generation → Model servers**. Enable it and select Ollama or OpenAI-compatible. For Ollama enter a base URL such as `http://192.168.1.20:11434`. For an OpenAI-compatible server enter its API base path, such as `https://models.example/v1`. Leave the key blank for an unauthenticated Ollama server. OpenAI-compatible mode accepts the Ollama host URL or its /v1 base URL. Click **Test connection & list models** to preview model names before saving. Click **Connect & refresh models** to see the count or connection error for each server. Clear **Default Ollama on the Inkwell host** for remote-only use. Choose a model under the server address and save it as the default. The ↻ button in the top bar reloads model lists after you add or remove models. Requests originate from the Inkwell server, so the address must be reachable from its container. HTTPS uses the system certificate trust store.

Ollama connections support native context and thinking inspection. OpenAI-compatible connections support model discovery, chat streaming and structured output when the server implements JSON Schema response formats. Context and thinking behavior depend on the server. Keys stay in the local settings file and are omitted from exports. Imported settings disable the saved network connection until you enable it again.

### Model routing

The primary model server uses INKWELL_OLLAMA_URL in Compose or OLLAMA_HOST with npm. To add servers, set a comma-separated list of trusted names and base URLs, then recreate the container.

~~~ini
INKWELL_OLLAMA_ENDPOINTS=desk=http://192.168.1.20:11434,gpu=http://192.168.1.21:11434
~~~

Pick `desk::model` or `gpu::model` in the top bar or **Settings → Models by task**. Only the model name is sent to that runner. Each task can use different context, response and thinking settings. Use **Default section size** to control import, automatic summaries and new reviews. The Review panel overrides the section size for that book. Effective sizes adapt to context and rewrite output space. Names are portable across machines. The endpoint addresses stay with the deployment. The connection indicator checks the primary server.

### Move a book or library

| Goal | Control |
| --- | --- |
| Save a reading copy | Export → Download .txt, or choose a chapter and download just its prose |
| Transfer a project | Export → Export book .sqlite, then Home → Import database on the destination |
| Back up everything | Settings → Database & restore → Export library .sqlite |
| Transfer preferences only | Settings → Database & restore → Export settings |

Book imports receive a fresh ID and preserve existing projects. Full-library restore requires an empty books directory. Settings and library restores disable cloud generation. Model weights and cloud API keys stay on the machine. Exported databases contain readable drafts and notes, including revision originals. Keep them private and import only trusted files.

The live library stays in editable folders. SQLite snapshots have a versioned manifest table (format, scope, settings) and a files table (book_id, path, content). Chapter blobs contain UTF-8. For example, run this query in a SQLite reader.

~~~sql
SELECT book_id, path, CAST(content AS TEXT) FROM files WHERE path LIKE 'chapters/%.md';
~~~

### Review a long draft (4-stage agentic editorial desk)

1. **Build story memory** processes all chapters in order, even for a single-chapter review. It saves a chapter summary with running character development, ages, locations, details, plot and style. Check model-generated facts against the source. Edit any completed memory entry and choose **Save review** to keep a correction. The next run refreshes changed chapters and dependent memory.
2. **Run editorial desk** runs specialist passes across your choice of lenses (**Continuity & Canon**, **Pacing & Structure**, **Character & Voice**, **Line & Craft**, plus classic section summary) against the condensed book, your brief, the outline and story bible. Choose **Chunking strategy** (**Adaptive by stage & lens**, **Cross-chapter stream**, **Scene-aligned**, **Fine line-edit**, or **Fixed section size**) and **Batch compatible lenses per window** to pack short chapters, align splits to scene breaks and dialogue, keep static book context first for Ollama KV-cache reuse, and cut multi-lens prompt ingestion dramatically. Jobs continue running in the background when you switch views inside the same book, with live progress and a Stop control in the top bar. Each finding offers **Open in Write**, **✦ Fix with AI** (opens Write, locates the quote, and generates a reviewable diff), and **✓ Resolve**.
3. **Synthesize revision plan** acts as a managing editor: for multi-chapter or large finding sets, it runs hierarchical map-reduce synthesis (per-chapter plans plus a book-wide strategy and cross-chapter rules) into editable directives with **✦ Prepare verified revisions from plan →**.
4. **Revise from plan & notes** takes your approved directives and instructions and prepares a separate draft sequentially using the rewrite model, only filling missing Story Memory entries instead of re-summarizing earlier chapters. With **Targeted auto-edit** enabled, only sections matching open findings or chapter directives are rewritten while clean prose is skipped with zero extra LLM calls. With **Self-verify** enabled, a verifier pass checks each revised section against the requested edits and canon and runs at most one bounded repair pass before saving. Ready chapters auto-open to show inline word-level diffs with a toggle to **Edit text**, keep individual originals, then apply a chapter or approve all ready chapters.
5. **Automatic tidying & cleanup** — applying a Stage 4 chapter revision (with **Auto-clear** enabled by default) automatically resolves addressed specialist findings, marks addressed Stage 3 directives as completed, clears superseded classic reports/saved notes, and moves applied or outdated markups into a collapsed archive so Undo stays available until dismissed. Accepting a finding-linked AI revision in **Write** also marks that note resolved (and **Undo AI change** reopens it). Use the **Editorial desk** cleanup bar (**Clear finished & stale**, **Clear selected chapter**, **Clear desk…**) or per-item **Remove** / **Clear** controls to prune old reviews without touching applied prose or Story Memory.
6. **Rich Story Context Cards, Visual Graph & linked studio tools** — in **Story bible**, Character cards track age, birth/timeline marker, body features, mental features, typed relationships (`mom`, `kid`, `friend`, `love`, `rival`, etc.), and per-chapter state changes; Location cards track type, sensory features, history, rules/hazards, links, and per-chapter status; and **Theme links & custom context cards** connect motifs, factions, artifacts, subplots, world rules, or any custom category to characters, locations, and chapters. Use the interactive **World & relationship graph** to drag nodes and scrub the chapter timeline, click **✦ Extract rich cards & relationships** to pull structured updates from any chapter, and click **🔍 Inspect AI context** (in Story Bible, Write, or Editorial Desk) to inspect the exact machine-readable JSON `# CONTEXT GRAPH` and token breakdown sent to local models. In **Outline** or **Write → Beats**, use **✂ Split / merge** to losslessly divide long chapters or merge short ones. In **Write**, use **✦ Suggest 3 next directions**, pin/unpin active Story Bible entities, toggle **Full width**, enter **Focus** mode (`Ctrl+Shift+F`), and **Undo AI change**.

### Model capability planner & Docker performance diagnostics

- **Settings → Models by task → Model capability planner** inspects the selected local model (parameter count, family, max context, and thinking support) and classifies it into an advisory category (for example **Heavy Creative & Analysis · 22B–38B** such as Gemma 4 26B, **Compact Fast · 1B–9B**, or **Thinking / Reasoning-Native**) with one-click recommended budgets and chunking grains. Nothing is hard-locked — you can override or tune every knob freely.
- **Performance & AI diagnostic log export** records privacy-safe operational timings (`loadMs`, `promptEvalMs`, `evalMs`, `genTokPerSec`, `promptTokPerSec`, chunk mode, token counts, retries, and errors — never prose, thinking traces, or API keys) to a rotating JSONL file beside your books directory (`/data/logs/inkwell-perf.jsonl` in Docker, i.e. `./data/registry/logs/inkwell-perf.jsonl` with [compose.registry.yaml](compose.registry.yaml)). Export a ready-to-share Markdown diagnostic report or raw JSONL log from **Settings → Database & restore → Performance & AI diagnostics**, or directly via:

~~~sh
curl -fsS http://127.0.0.1:4323/api/logs/export?format=markdown -o inkwell-ai-diagnostics.md
curl -fsS http://127.0.0.1:4323/api/logs/export?format=jsonl -o inkwell-perf-log.jsonl
~~~

Open WebUI chat exports in JSON are supported as manuscript input. Select one conversation and preview its assistant replies. Inkwell follows the active branch when available, skipping user prompts and common reasoning blocks. This imports draft text only. Chats, model presets and the Open WebUI database are separate formats.

## Original studio features

- **Plan mode** — a real conversation. Inkwell asks **one question at a time**, each
  written from everything you've already told it, and suggests the next one so you can
  **Ask this** or **Skip**. The transcript is saved, so you can leave and resume.
  When you're ready it builds a four-act outline **and** a story bible from the transcript.
- **Outline map** — your book as a node graph. Chapters are cards coloured by act,
  wired in reading order, and **draggable** (positions persist to disk). Toggle to
  **List view** for summaries and beats, or **Auto-arrange** to reset the layout.
  A live stats bar tracks total words, acts, average chapter length and pacing.
- **Workspace shell** — icon rail for Home / Outline / Notes / Bible / Cards / Export,
  a book-and-chapter sidebar, and a context panel showing the interview, a **memory
  snapshot** (characters, locations, themes, timeline) and a story-bible peek.
- **Anti-amnesia context engine** — every generation is assembled from three layers:
  the whole-book synopsis + running summary, the current chapter's beats, and the
  immediate paragraphs. It never loses the thread.
- **Story Bible** — characters, locations, themes, style. The single source of truth
  the AI is checked against so the story stays consistent.
- **Notes → revise → iterate** — select any passage, write real editorial notes on it
  ("cut the exposition, make her anger cold not loud, end on the door closing"), and get
  it rewritten. Not happy? Hit **More notes ↻** and give feedback on the revision itself —
  it keeps the original, its last attempt, and your new notes in view. Ten one-click
  preset notes (Tighten, Raise the tension, Deepen the POV…) for speed. Ctrl+Enter sends.
- **Edit-alongside, diff-first** — every rewrite shows as an inline word-level diff you
  accept/reject, like a code review for prose. You stay in control of your voice.
  Passages are replaced by exact offsets, and seams are cleaned automatically so a
  mid-sentence revision never leaves duplicated words or stray punctuation.
- **Refine the structure with notes** — critique the whole outline ("the middle act is
  rushed, split it"; "move the reveal earlier"; "aim for 18 chapters") and get a revised
  outline with a **before/after preview** (new / moved / kept chapters colour-coded).
  Or **Rebuild from interview** to fold newer answers into the whole plan. Both preserve
  any chapters you've already written.
- **Talk to it, out loud** — answer interview questions by speaking instead of typing, which
  is where thin answers come from. The transcript lands in the box as editable text, and gets
  checked against your story bible so *"Marin Veil in Sable Port"* becomes **Maren Vale in
  Sableport** — matched on sound, not spelling, with every correction shown and undoable.
  Inkwell also **reads your prose back to you**, tracking the selection as it goes, which is
  the fastest way to hear a clunky sentence. Both directions are on-device only: it uses your
  system's local voices, and it refuses to dictate at all rather than stream your voice to
  someone's server.
- **Pages — see the printed book** — every chapter laid out as real pages at a real
  trim size, paginated by the browser itself, so what you see is what prints. Choose the
  trim (5×8 up to 8.5×11), the margins, the typeface, the size and leading, justification,
  drop caps, chapter openers, running heads, page numbers, scene-break ornaments and the
  colour of the paper. Six named looks (Classic literary, Modern minimal, Dark academia,
  Pulp paperback, Illustrated, Submission manuscript) to start from, or ask your local
  model to **design the book for you** from its genre and tone. Facing-page spreads on a
  desktop, one page and a swipe on a phone, and **Print → PDF** at the exact trim size.
- **Art on the page, with the text wrapping around it** — drop an image onto the page,
  pin it to a paragraph, and choose how the prose flows around it: a box, a circle, an
  oval, or **the artwork's own outline**, traced from the transparent edges of a PNG so
  the text hugs the shape itself. Captions, frames, tilt, bleeds. Upload a font file and
  it's used on the page and embedded in the EPUB.
- **Picture books, not just novels** — pick the kind of book when you start one and the
  whole app changes shape. The unit becomes a **spread** (two facing pages, one picture, a
  line or two of text), the interview asks about the page turn and the refrain instead of
  the midpoint reversal, and the page starts square. The planner lays out all fourteen
  spreads in one pass — the words on each, plus a note on what the picture shows — and the
  writing prompt carries a real word budget (12 words for a board book, 45 for a picture
  book, 90 for an early reader) so the model can't bury it under a page of novel. The words
  and the pictures are explicitly told to carry different halves.
- **A locked visual bible** — one style line for the whole book, a fixed palette, and per
  character a physical description of the one unmistakable thing they always have. Every image
  prompt copies that description in verbatim and ends on the same style line — which is the
  only reason your protagonist doesn't change shape between pages.
- **Drawing built in — Inkwell installs the engine for you** — Settings › Illustration, turn it
  on, pick how good you want the pictures, press **Set it up for me**, watch a progress bar.
  No Python, no virtual environment, no CUDA toolkit, no second program to babysit: one native
  binary ([stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)) and one model
  file, kept in an `engine/` folder beside your books and run by Inkwell itself. Three models to
  choose from, each showing **its download size and its licence before you commit** — Sketch
  (SD 1.5, 2.1 GB), Storybook (SDXL, 6.9 GB, the default) and Finest (FLUX.1-schnell, 10.3 GB,
  Apache 2.0). Downloads resume if interrupted, cancel if you change your mind, and **Remove and
  free the space** deletes the lot. The model stays loaded between pictures, so only the first
  drawing of a session waits for it.
- **…or keep the setup you already have** — same dropdown also takes **ComfyUI** (bring your own
  API-format workflow if you like), **AUTOMATIC1111 / SD.Next**, or **Ollama** (macOS only for
  image generation as of early 2026). Pictures are saved into the book's own folder as ordinary
  PNGs and flow into Pages, print and EPUB. And you can always draw them yourself and drop them
  in — the Art panel has taken your own files since day one.
- **Works from your phone** — icon rail becomes a tab bar, panels become drawers, the
  outline map takes touch. Run it on your desktop and open it from anywhere on your
  network (see *Reading & writing from your phone* below).
- **Everything is a file** — each book is a folder of Markdown + JSON on disk.
  Portable, backup-able, git-able.
- **Lean Story Bible & collapsible workspace** — tune Story Bible extraction strictness
  (**Strict & minimal**, **Balanced**, **Detailed**), extraction temperature, and
  existing-cards-only mode to keep context budgets small. Run **AI cull, condense & merge**
  across Characters, Locations, and Theme Links with live token-savings previews and undo,
  collapse/expand any Bible card or section, and collapse or resize the left/right workspace
  frames.

## Local writing studio

Start with **Settings → Models by task**. Each task can use a downloaded Ollama model, context length, response ceiling and supported thinking mode. A task with no override follows the top bar and its normal defaults. Save settings after editing. Switching large models between calls can take longer than generating a short answer.

| Task | Starting context / response tokens | How to use it |
| --- | --- | --- |
| Planning & outline | 32,768 / 4,096 | Design the outline and seed the story bible. |
| Draft & continue | 16,384 / 2,048 | Continue a scene. Increase surrounding prose in Settings to include more of the current chapter. |
| Rewrite & refine | 32,768 / 4,096 | Select a scene or a short chapter and give precise editorial instructions. |
| Review & import | 16,384 / 2,048 | Extract summaries and check flow. Start with 3,000-token sections. |

These are starting points for experiments. Use **Measure speed** in the task panel to run a short synthetic paragraph on the selected model. The panel shows Ollama's advertised maximum, current loaded window and VRAM use when reported. The sample reports generation speed and total elapsed time. A 30 GB file on a 64 GB GPU leaves room for overhead, cache and other processes. Choose the window by testing the actual runner. A larger window can increase memory use and latency.

For example, 32,768 context tokens with 4,096 response tokens and 512 tokens of instruction allowance leave about 28,160 tokens for other input. With thinking off, 4,096 generated tokens can hold roughly 2,860 English words. A 4,000-word rewrite will usually fit better as two passages. The prose estimate is approximate. Thinking uses part of the same response budget. The writing panel reports actual prompt and generated tokens and speed when Ollama returns them. Review thinking modes with **Auto** first. Reasoning stays out of the draft. Pick a supported mode from the inspected model's menu.

### Docker testing

From the checkout, with Docker Compose and an Ollama server reachable from the container:

~~~sh
mkdir -p ./data
docker compose up -d --build
~~~

Open **http://127.0.0.1:4322**. The container runs the studio. Ollama and model weights live on the host. To change the defaults, set environment variables in an ignored .env file:

~~~ini
INKWELL_PORT=4322
INKWELL_OLLAMA_URL=http://host.docker.internal:11434
INKWELL_DATA=./data
INKWELL_UID=1000
INKWELL_GID=1000
~~~

Set the UID and GID to the output of id -u and id -g for the local account that owns the directory. On Linux use a host address Ollama accepts from Docker. The settings file and books are under the mounted directory. Recreating the container keeps this directory. For a clean test, use another empty directory and project name.

~~~sh
mkdir -p ./data/clean
INKWELL_DATA=./data/clean INKWELL_PORT=4323 docker compose -p inkwell-clean up -d --build
~~~

Keep the database outside the mounted folder. The importer also reads legacy gzip .inkwell backups. Uploads are limited to 128 MiB and portable exports to about 89 MiB of source files. For larger libraries, copy the mounted directory while stopped.

Stop only the disposable project and remove its local image with:

~~~sh
docker compose -p inkwell-clean down --rmi local
~~~

The checkout contains **AGENTS.md** and **GEMINI.md** for local coding agents. Point the editor or agent at the project root. Docker builds from the code in this directory and runs as an unprivileged UID. Manuscripts, backups and .env stay outside the image and Git.

## Bring in an existing manuscript

In **Home → Import manuscript**, choose text, Markdown, Open WebUI JSON or DOCX (up to 4 MB and
500 chapters). Use numbered chapter lines such as `Chapter 1: Departure` or Markdown
headings such as `## Departure`. Check the preview for accidental breaks. If a story
has no headings, choose **Keep as one chapter**. The importer treats headings as titles
and preserves the prose as plain text with normalized line endings.

**Extract outline** sends the draft to the selected Ollama model one section at a
time. Long chapters use multiple sections, sized by the default section tokens and available review context. Review the
summaries and story beats against the source text. You can edit them, stop extraction,
and resume it while the preview is open. Changing chapter breaks clears the preview.
Manual import works without a model.

**Create new book** saves a separate copy in reading order under one act and opens
the outline list. To rewrite or expand a passage, open its chapter in Write, select
the passage and review the suggested text before accepting it.

In the interview panel, **Resume interview** shows the number of saved answers and
the pending or suggested question. Continue to the appropriate control to answer,
review the suggestion or request another question.

## The guide

There's a full illustrated guide — how the interview works, how the memory engine keeps
your book straight, how to control the model's creativity, how to set up Ollama and pick
a model, and how to write from your phone.

- **Online:** <https://joshuaopel.github.io/inkwell/>
- **Offline:** click the **?** in Inkwell's top bar (`http://localhost:4321/guide.html`)

It lives at [`index.html`](index.html) in the repo root — one file, which is both
the published site and the page the app serves.

It ships inside the app and uses no webfonts or CDNs, so like everything else here it
works with the network unplugged.

## Screenshots

The outline as a draggable, act-coloured node map, with a live interview panel and memory snapshot:

![Outline map](promo/01-outline-map.png)

Give a passage editorial notes and get a diff you accept or reject — a code review for prose:

![Notes → revise](promo/05-write-notes.png)

Critique the whole structure and preview the revision before applying it:

![Refine structure](promo/refine-structure.png)

## Requirements

- [Node.js](https://nodejs.org) 22.13+
- [Ollama](https://ollama.com) running locally, with at least one model pulled.

Small models (like `qwen2.5:3b`) work for testing the flow, but for real prose pull
something bigger:

```bash
ollama pull gemma4:e4b     # ~10 GB, plans and writes well
ollama pull llama3.1:8b
ollama pull mistral-nemo
```

Model names move — `ollama.com/library` has the current releases, and `ollama list`
shows what you already have.

**For drawing picture books:** nothing extra to install. Inkwell downloads its own drawing
engine and model on request (Settings › Illustration) — budget 2–10 GB of disk depending on
which model you pick, and a graphics card if you want a picture in seconds rather than
minutes. Windows, Linux and Apple-silicon Macs are covered. If you already run
[ComfyUI](https://github.com/comfyanonymous/ComfyUI) or
[AUTOMATIC1111](https://github.com/AUTOMATIC1111/stable-diffusion-webui), point Inkwell at
that instead.

## Run

```bash
npm install
npm start
```

Then open **http://localhost:4321**. Pick your model in the top-right, create a book,
and start in Plan mode.

## Validate the AI pipeline

Inkwell tests the request at the model boundary instead of judging only whether an
answer sounds plausible:

```bash
npm test
```

The suite checks prompt contracts directly and starts a protocol-compatible stand-in
Ollama server that captures Inkwell's real HTTP requests. It verifies that the full
interview transcript, breadth-first story dimensions, book tone, running summary,
chapter plan and local prose actually reach the model. It also tests the return path,
including one bounded repair when a model asks another question in the same dimension
while major dimensions remain open.

The deterministic suite proves wiring and contracts. Real-model scenario checks are a
separate quality layer: they ask whether the questions are insightful and the prose is
effective after the correct assignment has been delivered.

## Reading & writing from your phone

Inkwell listens on every network interface, so once it's running on your desktop it's
already reachable from anything else on the same Wi-Fi. On startup it prints the address
to use:

```
  Inkwell  ·  your local AI writing studio
  ▸ http://localhost:4321
  ▸ http://192.168.1.24:4321   ← from your phone, on the same network
```

Open that second URL on your phone or tablet and you get the whole studio: the outline
map (drag chapters with a finger), the editor, the AI panel as a bottom sheet, and the
Pages view one page at a time — swipe left and right to turn pages. Add it to your home
screen and it runs full-screen like an app.

Only the machine running Inkwell needs Ollama; your phone just talks to Inkwell. Nothing
leaves your network either way.

Two things worth knowing:

- **Anyone on your network can reach it.** There's no login — it's a personal tool, and
  it assumes your LAN is yours. On a shared or public network, restrict it with
  `INKWELL_HOST=127.0.0.1 npm start`, which goes back to this-machine-only.
- **Firewalls.** macOS and Windows may ask to allow incoming connections the first time.
  Say yes, or the phone won't find it.

## Designing the page

The **Pages** tab in the rail shows your book as it will actually be printed, not as a
text box. Pagination is done by the browser's own layout engine at the real trim size, so
line breaks, justification, drop caps and text wrapping around art are the genuine
article — the same engine that draws the PDF.

- **Design panel** — trim size and margins (inner margin is the binding edge), typeface,
  size in points, leading, letter-spacing, justification and hyphenation, first-line
  indent, paragraph spacing, drop caps / raised caps / small caps, chapter-opener style
  and numbering (Chapter I / 1 / One), ornaments, running heads, page numbers, scene-break
  glyphs, paper tint, ink colour and texture. Every control previews live.
- **Let the model design it** — hands your genre, tone and themes to the same local model
  that writes your prose and gets back a full design plus a sentence on why. Its answer is
  validated against the catalogue, so a small model can't produce a broken page; anything
  it gets wrong falls back to the named look it was aiming at. Everything stays editable.
- **Art** — drag an image onto the page, or add it from the Art panel. Pick a side, a
  width, and how the text should wrap: box, circle, oval, or the artwork's own outline.
  Click any paragraph to move the picture there. Captions and frames optional.
- **Print / PDF** — prints at the chosen trim with the chosen type. Use your system print
  dialog's "Save as PDF". Running heads and folios are drawn by Inkwell on screen but left
  to the printer for PDFs, so a printed page won't show them.

Your design lives in `design.json` next to the book, and art in `assets/` — so a book
folder still holds everything.

## Where your work lives

```
Inkwell/books/<book-id>/
  book.json      title, author, premise, POV, tense
  bible.json     characters, locations, themes, tone, style, running summary
  outline.json   acts + chapter structure + map positions
  plan.json      the interview transcript (so Plan mode can resume)
  notes.md       freeform project notes
  design.json    trim size, margins, typography, page furniture
  art.json       where each picture sits in the prose
  assets/        the images and fonts you've uploaded
  chapters/*.md  your actual prose
```

Picture books use the same layout — a spread is stored as a chapter, so the folder is
identical and a book can be read either way. `book.json` gains `kind` and `ageBand`,
`bible.json` gains the visual style, palette and refrain, and each chapter gains what
its picture shows and the prompt last used to draw it.

Books created before the outline-map rewrite still open fine — they inherit the
default four acts and auto-arrange on first view.

Back this folder up and you've backed up everything. The one thing not worth backing up
is `engine/` — that's the downloaded drawing engine and its model, and Inkwell will
fetch them again on request. It's gitignored for the same reason.

## Cloud models (optional, and deliberately second)

Some machines genuinely can't run a model — a locked-down work laptop, an 8 GB
Chromebook, a tablet. For those, Settings → **Where the model runs** takes an API key
and adds those models to the picker under a **Cloud · billed per word** heading, so
it's always obvious which one costs money.

- **OpenAI-compatible** — OpenAI itself, or point the base URL at OpenRouter, Groq,
  Together, LM Studio, llama.cpp… anything speaking the same API.
- **Anthropic** — Claude models, direct.

Everything else is unchanged: same interview, same three-layer memory, same diff gate,
same EPUB. You can switch between a local and a cloud model mid-chapter.

Your key is written to `settings.json` on your machine (already git-ignored) and is
**never sent back to the browser** — the UI is only told whether one is set. Cloud
streaming is translated into the same wire format Ollama uses, so the rest of the app
can't tell the difference.

If you can run a model at home, run it at home. The cloud path re-introduces both
things this project exists to avoid: a meter, and your manuscript leaving your machine.

The provider layer lives in `lib/ollama.js` — adding another service means one more
entry with the same `{ listModels, chatOnce, chatStream, health }` shape.

## Settings

The gear icon opens a settings panel, saved to `settings.json` beside the `books/`
folder (not in browser storage, so it survives cache clears):

- **Model & generation** — default model, temperature, top-p, repeat penalty,
  context window, response length. These are passed straight to Ollama.
- **What the model is told** — how many words of surrounding prose to send, and
  whether to include the story bible and the running summary. Trim these if
  generations feel slow; everything here goes on *every* request. **Keep the summary
  current automatically** folds each chapter into the running "story so far" when you
  leave it, so the whole-book memory layer never goes stale (the Bible tab has a
  manual ↻ for catching up an older book).
- **Editor** — font size, line height, line width (in characters), spellcheck.
  Sliders preview live as you drag them.
- **Connection** — Ollama host, status, and a model refresh.

- **Voice** — which on-device voice reads to you, how fast, whether interview questions are
  read automatically, and whether dictation is corrected against the story bible. Dictation
  needs a browser that can transcribe on-device (Chrome or Edge today); reading aloud works
  everywhere. Inkwell will tell you which you've got.

- **Illustration** — for picture books. Off by default; nothing is downloaded and nothing
  tries to reach an image generator until you turn it on. The default engine is the one
  Inkwell installs itself — pick a model tier and press **Set it up for me**. Or switch the
  dropdown to ComfyUI, AUTOMATIC1111 / SD.Next or Ollama and give it an address, a checkpoint
  and optionally your own ComfyUI workflow in API format. Plus picture shape, detail (steps —
  leave it on *automatic* and the built-in engine uses what its model was built for), and a
  global "always avoid" list. **Test connection** says whether it answered.

Page design is per-book rather than global, and lives in the Pages tab.

## Config

Environment variables (all optional):

- `PORT` — web server port (default `4321`)
- `INKWELL_HOST` — interface to bind (default `0.0.0.0`, i.e. reachable from your
  network; set `127.0.0.1` to keep it on this machine only)
- `OLLAMA_HOST` — Ollama URL (default `http://localhost:11434`)
- `INKWELL_BOOKS` — where books are stored (default `./books`)
