# 🕸️ MeshMind

[![npm](https://img.shields.io/npm/v/meshmind.svg)](https://www.npmjs.com/package/meshmind)
[![CI](https://github.com/AntoniovanDijck/meshmind/actions/workflows/ci.yml/badge.svg)](https://github.com/AntoniovanDijck/meshmind/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/meshmind.svg)](LICENSE)
[![node](https://img.shields.io/node/v/meshmind.svg)](https://nodejs.org)

**One MCP server. Three superpowers for your AI agent — keyless, local-first, no setup.**

> Built for **AI engineers, senior devs, and power users** who want their coding agent to understand large codebases, stay current with fast-moving topics, and stop wasting the context window.

---

## 🎬 See it in action

Ask your agent in plain language — MeshMind picks the right tool:

```
You:    "Map this repo and show me hub modules and import cycles."

Agent:  Scanning 87 files… (AST: 71, regex: 16)
        📦 4 communities detected
        🔗 Hub nodes: server.ts (degree 12), mapper.ts (degree 9)
        ⚠️  Import cycle: api.ts → auth.ts → api.ts
        Summary: 312 edges, 6 orphan files, 2 god nodes
```

```
You:    "What's the latest on Bun vs Node in the last 30 days?"

Agent:  Researched 12 sources (847 results → 42 after fusion + dedup)
        🔥 Top corroborated theme: Bun 1.2 HTTP perf benchmarks
           Sources: HN (score 847), Reddit r/javascript, Dev.to (3 posts)
        📌 Entities: Bun, Node 22, Deno, WinterTC
        💡 Diverging signal: GitHub issues show Node winning on compatibility
```

```
You:    "I have ~400 tokens of room left. Crush this 8k-line log to fit."

Agent:  crush_file → targetTokens=400 (auto-escalation)
        [strip,whitespace,line-dedup,json-min]      → 6,210 tok
        [+stopwords]                                → 4,980 tok
        [+summarize]                                → 1,520 tok
        [+truncate maxLines=44]                     →   353 tok  ✓
        53,000 tokens → 353 tokens  (-99.3%)
        ref: cf_a3f9… (persisted — retrieve anytime, even tomorrow)
```

---

## ⚡ Three superpowers

```
🧭 MAP YOUR CODE          📰 RESEARCH WHAT'S NEW       🗜️ CRUSH THE TOKENS
─────────────────────     ──────────────────────────    ─────────────────────────
Real AST dependency       Last-N-days signal from       Reversible compression
& call graph              12 keyless public sources     with exact BPE counts

TS/JS via TypeScript      HN · Reddit · GitHub          11 composable algorithms
compiler API              Lobsters · Bluesky            skeleton · focus (query)
                          Stack Overflow · Lemmy        near-dedup (MinHash)
Python/Go/Rust via        Dev.to · Mastodon             json-sample · summarize
ast-grep/tree-sitter      YouTube (via Piped)

Communities (modularity)  BM25 + rank fusion (RRF)      LRU-bounded reversible
Cycles, hubs, hotspots    MMR diversity, themes         cache — get originals
Git co-change coupling
Mermaid/JSON export       Entities + trending terms     back anytime via ref
repo_map: PageRank        Local TTL cache               fact-retention benchmark
find · neighbors · impact
detect_changes (git diff)
Incremental on-disk index
```

The killer combo: pipe research output **straight through the compressor** — agent reads the signal, not the token bill.

---

## 🎯 Who this is for

**Use MeshMind if you are:**
- An AI engineer or developer who uses Claude Code, Cursor, or a similar coding agent daily
- Working on large or unfamiliar codebases where the agent needs structural context fast
- Researching fast-moving topics (new frameworks, API changes, community debates) without paying for search APIs
- Hitting context window limits and want reversible, measurable compression

**When NOT to use MeshMind:**
- You need **real-time data** (research window is 30 days by default, not live search)
- You need **authenticated sources** (all 12 sources are public/keyless — no paywalled content)
- You need **code execution or modification** (MeshMind is read-only: maps, reads, compresses)
- Your codebase is **gigantic** (100k+ files) — use `maxFiles` to scope it, or a dedicated code-index tool

---

## ⚡ Quick start (60 seconds)

```bash
# Claude Code — one command, done:
claude mcp add meshmind -- npx -y meshmind
```

No API keys. No build step. `npx` fetches it on first run. For other clients see [Install in an MCP client](#install-in-an-mcp-client) below.

---

## 🔒 Security & privacy

**Everything runs locally. Nothing is sent to a MeshMind server — there isn't one.**

- **Codebase mapping** — reads files on your machine, builds the graph in memory, returns a summary. No data leaves the process.
- **Research** — fetches a fixed list of public endpoints (HN, Reddit, GitHub, …). Only your search topic is sent to them; no auth tokens are required or stored. Results are third-party text, so MeshMind labels them as untrusted in its output.
- **Compression** — runs in-process. To make compression reversible, the **original text is saved to disk** under `MESHMIND_HOME` (default `~/.meshmind`), unencrypted, readable only by your user (`0700`/`0600`), capped at `MESHMIND_CACHE_MAX` entries. Don't compress secrets you wouldn't want on disk.
- **Summarization** — `summarize: true` runs a **local** extractive summarizer; nothing leaves the process. Only if you also pass `summarizer: "host"` is the text sent to your **own MCP client's LLM** via MCP sampling (the model your agent already uses). Sampling is deprecated in the 2026-07-28 MCP spec, so it is opt-in and falls back to local when the client doesn't support it.

Codebase scans skip `.env` files, key/credential-shaped filenames, `node_modules`, and dotdirs. `crush_file` and `filePath` refuse credential-shaped files too. That filter is a convenience, not a sandbox — for a real boundary, set `MESHMIND_ALLOWED_ROOTS` (below). Full threat model: [`SECURITY.md`](SECURITY.md).

### Configuration

All optional, set as environment variables in your MCP client config:

| Variable | Default | What it does |
|---|---|---|
| `MESHMIND_ALLOWED_ROOTS` | _(unset: any path)_ | Directories MeshMind may read, separated by `:` (`;` on Windows). When set, every `path` / `filePath` must resolve inside one of them, symlinks included. **Recommended.** |
| `MESHMIND_HOME` | `~/.meshmind` | Where originals and lifetime stats are stored. |
| `MESHMIND_CACHE_MAX` | `500` | Max stored originals (least recently used are evicted). |
| `MESHMIND_MAX_INPUT_BYTES` | `5242880` (5 MB) | Largest `text` or file accepted by the compression tools. |
| `MESHMIND_RESEARCH_TTL` | `3600` | Seconds a research result is served from the local cache. `0` turns the cache off. |
| `MESHMIND_INDEX` | _(on)_ | `0` disables the incremental codebase index (every scan parses every file). |

```json
{
  "mcpServers": {
    "meshmind": {
      "command": "npx",
      "args": ["-y", "meshmind"],
      "env": { "MESHMIND_ALLOWED_ROOTS": "/Users/me/code" }
    }
  }
}
```

---

## Tools

### `scan_local_codebase`

`{ path, raw?, maxFiles?, history? }` — dependency graph with real AST extraction.

- **TS/JS/TSX/JSX** — TypeScript compiler API (true AST, not regex)
- **Python, Go, Rust** — ast-grep / tree-sitter grammars
- **Everything else** — regex fallback
- Edges carry `EXTRACTED / INFERRED / AMBIGUOUS` confidence labels
- TS/JS calls are resolved **through the file's imports** (named, default, namespace and `await import()`), so `foo()` links to the module it really comes from and `str.match()` links to nothing
- **Communities** by modularity: Louvain local moves plus Leiden's connected-community refinement, deterministic (`src/community.ts`); hub/god node detection, import cycle detection, orphan detection
- **Git history** (`history: true`, default): **co-change coupling** — file pairs that change in the same commits, flagged when no import or call connects them — and **hotspots** (commits × lines)
- **Incremental index**: per-file extractions are kept under `MESHMIND_HOME`; a rescan only parses files whose size or mtime changed (`MESHMIND_INDEX=0` turns it off)
- Skips `node_modules`, build dirs, dotdirs, secrets-pattern files
- Default: compact summary with `ast=N` coverage; `raw: true` returns full JSON

**Example output** (MeshMind scanning its own `src/`, shortened):
```
# Codebase Map — /path/to/meshmind/src
files=10 (ast=10) lines=4260 symbols=156 edges=213 communities=2 langs=[.ts:10]

## Analysis
- ⚠️  Hub module: crusher.ts (degree 5).
- Hubs: crusher.ts(5), mapper.ts(4), server.ts(4), test-unit.ts(4), guard.ts(3)

## Files
- crusher.ts (881L) :: CrushMode,Algorithm,CrushOptions,CrushStep,CrushResult,…
- guard.ts (113L) :: isSensitive,GuardError,resolvePath,resolveDir,readTextFile,…

## Local dependencies
- crusher.ts -> store.ts
- server.ts -> crusher.ts, mapper.ts, recency_engine.ts, guard.ts

## Call graph (inferred)
- benchmark.ts → crusher.ts::countTokens [EXTRACTED]
```

---

### `export_codebase_graph`

`{ path, format? }` — export the dependency graph.

- `"mermaid"` — paste directly into docs, GitHub, or Obsidian
- `"json"` — nodes + edges for D3, Obsidian Canvas, or custom tooling

**Example Mermaid output:**
```
graph LR
  n0["astgrep.ts"]
  n1["crusher.ts"]
  n2["mapper.ts"]
  n3["server.ts"]
  n4["store.ts"]
  n1 --> n4
  n2 --> n0
  n3 --> n1
  n3 --> n2
```

---

### Graph navigation: `find_symbol`, `get_neighbors`, `impact`, `detect_changes`

The graph as a workspace instead of a dump — the tool set LocAgent (ACL 2025) showed agents localize code best with:

| Tool | Args | Returns |
|---|---|---|
| `find_symbol` | `{ path, name, limit? }` | declarations matching the name, with file:line, signature and callers |
| `get_neighbors` | `{ path, target, direction?, hops?, relations? }` | typed BFS from a file, `file::symbol` or name, with edge confidence |
| `impact` | `{ path, target, depth? }` | everything that depends on it, grouped by depth, plus files that co-change with it in git |
| `detect_changes` | `{ path, base?, depth? }` | `git diff` (default: uncommitted work) → touched functions → their impact |

All four are read-only; `detect_changes` runs `git diff` / `git ls-files` with a fixed argument list.

**Resources.** Scanned repos are also readable without a tool call: `meshmind://repo-map/{root}` (1,000-token map) and `meshmind://communities/{root}` (JSON), with the root URL-encoded.

---

### `repo_map`

`{ path, targetTokens?, focus?, maxFiles? }` — the most important signatures of a repo, within a token budget.

- Ranks files with **PageRank** over the reference graph (who imports/calls whom) and hands each file's rank to the symbols other files actually use — the approach of Aider's repo map.
- `focus: ["src/auth.ts"]` turns it into **personalized PageRank**: the map centres on the files you are editing and their neighbours.
- Signatures come from the same parsers as `skeleton` (bodies shown as `{ … }`). Default budget 1,000 tokens.

```
# Repo map — /path/to/meshmind/src
[meshmind] 27/260 symbols, 597/600 tok

recency_engine.ts:
│ export function scoreRelevance(topic: string, items: ResearchItem[]): void { … }
│ export async function research(topic: string, options: ResearchOptions = {}): Promise<ResearchResult> { … }
ranking.ts:
│ export function bm25(query: string[], docs: string[][], k1 = 1.2, b = 0.75): number[] { … }
│ export function rrf(signals: Signal[], k = RRF_K): number[] { … }
…
```

---

### `research_last_30_days`

`{ topic, windowDays?, sources?, perSource?, compress?, fresh? }` — multi-source community signal.

- **12 keyless sources:** `hackernews`, `reddit`, `github`, `github_issues`, `web`, `lobsters`, `bluesky`, `stackoverflow`, `lemmy`, `devto`, `mastodon`, `youtube`
- Entity extraction — surfaces salient names, libs, keywords
- Cross-source fusion — clusters results into themes (order-independent union-find on title similarity), boosts items corroborated by ≥2 independent sources
- Ranking from the retrieval literature — BM25 relevance, engagement as a percentile *within each source* (so GitHub stars can't drown out a Lobsters post), recency, and corroboration, merged with Reciprocal Rank Fusion and diversified with MMR
- Fail-soft — a blocked source returns nothing instead of crashing the run
- **Trending** — entities mentioned at least twice as often per day in the last 7 days as earlier in the window (a simple form of burst detection)
- **Cached** for an hour under `MESHMIND_HOME` (`MESHMIND_RESEARCH_TTL`); `fresh: true` bypasses it
- `compress: true` — pipes result through the crusher before returning

- `windowDays` up to 365, `perSource` up to 50. Sources without a date filter of their own (`web`, `devto`) are best-effort on the window.
- The output starts with a notice that the content is untrusted third-party text.

**Output shape** (illustrative values):
```
# Research: Bun vs Node (last 30 days)
fetched=2026-06-16T10:00:00.000Z items=42 sources=[hackernews,reddit,…]

## Key entities
Bun(18/4src), Deno(7/3src), WinterTC(3/2src)

## Themes (fused across sources)
- ✦ corroborated [hackernews/reddit/devto] Bun HTTP performance benchmarks (5 items)

## [hackernews] Bun is faster than Node on HTTP 847pts 312c rel=1
https://example.com/bun-http
date: 2026-06-02T14:11:00.000Z
…
```

---

### `get_optimized_context`

`{ text? | filePath?, mode?, targetTokens?, algorithms?, maxLines?, query?, summarize?, summarizer?, preview? }` — reversible compression.

**Three ways to drive it:**
- **Budget mode** — set `targetTokens` and MeshMind auto-escalates the pipeline (lossless-ish → query focus → JSON sampling + near-dedup → skeleton for code → stopwords → summarize → truncate) until the output fits. Returns an escalation log so you see how it got there.
- **Explicit** — pick your own `algorithms`.
- **Default** — leave both for the sensible lossless-ish pipeline.

Other options:
- **`query`** — say what you need ("why does the retry loop give up?"). MeshMind scores blocks (paragraphs, code blocks, or line groups for logs) with BM25 and keeps the relevant ones **whole**; with `targetTokens` it fills the budget by relevance per token. Works on `crush_file` too.
- **Algorithms (composable):** `strip` · `whitespace` · `line-dedup` · `json-min` · `json-sample` · `near-dedup` · `focus` · `skeleton` · `truncate` · `stopwords` · `summarize`
- **`json-sample`** — big JSON arrays shrink to their first/last items, every error-looking item, numeric outliers (> 3σ) and a count of what was dropped.
- **`near-dedup`** — MinHash + LSH over word shingles drops blocks that are near-copies of an earlier block (the RAG-concatenation case).
- **`skeleton`** (code) — keeps imports, types, classes and signatures, collapses function bodies to `{ … }` (`...` in Python). TS/JS via the TypeScript compiler, Python/Go/Rust via ast-grep, other brace languages via a conservative fallback. On this repo's source it saves ~85% while keeping every name.
- **Modes:** `code` · `web` · `auto`
- `summarize: true` — local extractive summary; add `summarizer: "host"` for an abstractive one via MCP sampling (deprecated in MCP 2026-07-28, falls back to local)
- `preview: true` — per-step savings breakdown **without** storing a ref or touching stats

**Example output (budget mode):**
```
[meshmind] budget=400 tok → 353 tok ✓ within budget | 52999→353 (-99.3%) | ref=cf_a3f9…
Escalation:
  [strip,whitespace,line-dedup,json-min] → 6210 tok
  [+stopwords]                           → 4980 tok
  [+stopwords,summarize]                 → 1520 tok
  [+truncate maxLines=44]                →  353 tok
```

If line-based truncation still can't reach the budget (a few enormous lines, minified JSON), a final head/tail **token cap** guarantees it.

---

### `crush_file`

`{ path, targetTokens?, mode? }` — read a file and compress it in one call.

The shortcut for "this file is too big to read." With `targetTokens`, auto-escalates until it fits; otherwise applies the default pipeline. Returns compressed payload + exact BPE savings + a reversible `ref`.

The file extension tells the `strip` step which comment syntax is real, so `#include`, Rust `#[attributes]` and JS `#private` fields survive, and Python's `//` operator isn't mistaken for a comment. Files over `MESHMIND_MAX_INPUT_BYTES` and credential-shaped files are refused.

---

### `retrieve_context`

`{ ref }` — recover the original uncompressed text from a `ref`.

**Persistent:** refs are stored on disk under `MESHMIND_HOME` (default `~/.meshmind`), so you can retrieve a blob you compressed in a previous session — even after a restart. LRU-bounded (default 500 entries; tune via `MESHMIND_CACHE_MAX`).

---

### `context_stats`

`{}` — token savings, both **session** (this process) and **lifetime** (persisted across restarts).

```json
{
  "session":  { "calls": 14, "originalTokens": 84200, "crushedTokens": 12300, "savedPercent": 85.4, "cachedRefs": 312 },
  "lifetime": { "calls": 1840, "originalTokens": 9_400_000, "crushedTokens": 1_900_000, "savedPercent": 79.8, "cachedRefs": 312, "firstSeen": "2026-05-01T…", "lastSeen": "2026-06-16T…" }
}
```

---

## Recipes

| You say… | MeshMind does… |
|---|---|
| "Map this repo and flag hub modules and import cycles." | `scan_local_codebase` → AST graph + analysis |
| "Export the dependency graph as Mermaid so I can paste it in the docs." | `export_codebase_graph` → Mermaid |
| "What did people say about `bun` vs `node` in the last 30 days?" | `research_last_30_days` → ranked, fused, multi-source digest |
| "Research Rust async, but compress it before you read it." | `research_last_30_days` with `compress: true` |
| "This stack trace is huge — dedupe and trim it before reading." | `get_optimized_context` with `line-dedup` + `truncate` |
| "Summarize this 20-page doc into the key facts." | `get_optimized_context` with `summarize: true` |
| "Show me just the signatures of this 3k-line file." | `get_optimized_context` with `algorithms: ["strip","skeleton"]` |
| "Give me back the full original of that compressed blob." | `retrieve_context` with the `ref` |
| "How many tokens have we saved this session?" | `context_stats` |

**Tip:** chain them. "Research X, compress it, and tell me the 3 corroborated themes" hits research → fusion → compression in one turn, and the agent only reads the crushed output.

---

## Install in an MCP client

MeshMind is on npm: <https://www.npmjs.com/package/meshmind>. No clone or build needed — `npx` fetches and runs it. The command is always `npx -y meshmind`; only the config location differs per client.

**Claude Code** (CLI — registers it for you):

```bash
claude mcp add meshmind -- npx -y meshmind
```

**Cursor** — `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "meshmind": { "command": "npx", "args": ["-y", "meshmind"] }
  }
}
```

**Claude Desktop** — `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`):

```json
{
  "mcpServers": {
    "meshmind": { "command": "npx", "args": ["-y", "meshmind"] }
  }
}
```

**VS Code** (Copilot/MCP) — `.vscode/mcp.json`:

```json
{
  "servers": {
    "meshmind": { "type": "stdio", "command": "npx", "args": ["-y", "meshmind"] }
  }
}
```

Any other MCP host (Codex, Gemini CLI, Windsurf, Zed, …) uses the same `command` + `args` pair in its own config format. See [`mcp.example.json`](mcp.example.json) for the canonical block.

Prefer a pinned global binary? `npm i -g meshmind`, then use `meshmind` as the command instead of `npx -y meshmind`.

### From source (for development)

```bash
git clone https://github.com/AntoniovanDijck/meshmind.git
cd meshmind
npm install && npm run build   # runnable server at build/server.js
```

Then point the client at `node /ABS/PATH/TO/meshmind/build/server.js`.

---

## Benchmarks

Real numbers from `npm run benchmark` (Node 22) on representative
payloads — not mocked. **Default pipeline** is deliberately conservative
(lossless-ish: strip/whitespace/line-dedup/json-min):

| Fixture | Orig tokens | Crushed | Saved | Time |
|---|---:|---:|---:|---:|
| HTML listing (1k rows) | 37,091 | 7,001 | **81.1%** | 5 ms |
| Source code (this repo) | 36,358 | 28,053 | 22.8% | 35 ms |
| Verbose log (2k lines) | 52,999 | 45,399 | 14.3% | 26 ms |
| JSON array (2k objects) | 149,998 | 90,000 | **40.0%** | 47 ms |
| RAG concat (200 chunks) | 18,000 | 17,800 | 1.1% | 5 ms |


The default pipeline only removes low-risk noise — that's why near-duplicate
prose barely moves. The content-aware steps are where the savings live:

| Fixture | Orig tokens | Crushed | Saved | Time |
|---|---:|---:|---:|---:|
| Source code + `skeleton` | 53,063 | 7,849 | **85.2%** | 161 ms |
| RAG concat + `near-dedup` | 18,000 | 102 | **99.4%** | 36 ms |
| JSON array + `json-sample` | 149,998 | 266 | **99.8%** | 41 ms |

**Budget mode** escalates through lossy stages until your target is hit.

| Target | Result | Hit? | Time |
|---:|---:|:---:|---:|
| 2,000 | 1,715 | ✓ | 132 ms |
| 1,000 | 868 | ✓ | 130 ms |
| 400 | 353 | ✓ | 131 ms |
| 150 | 126 | ✓ | 113 ms |

*(52,999-token verbose log → any budget you ask for.)*

### Does the meaning survive? Fact retention

Savings are worthless if the facts are gone. The benchmark plants facts
("needles") in each fixture and counts how many survive:

| Fixture | Pipeline | Out tokens | Facts kept |
|---|---|---:|:---:|
| Log, 53k tok + 3 incidents | budget 400 | 353 | 0/3 |
| Log, 53k tok + 3 incidents | budget 400 + `query` | 298 | **3/3** |
| JSON 2k rows + 3 anomalies | `json-sample` | 360 | **3/3** |
| RAG 200 chunks + 2 facts | `near-dedup` | 137 | **2/2** |
| Source code, 58 exported functions | `skeleton` | 7,849 | **58/58** |
| Source code, 58 exported functions | budget 2,000 | 2,000 | 47/58 |

The lesson: a budget without a `query` keeps the head and tail of a log and
loses what's in between; tell MeshMind what you're looking for. Reproduce
everything with `npm run benchmark`.

## Build & test

```bash
npm install
npm run build          # tsc → build/
npm test               # offline: unit tests + MCP integration (no network)
npm run test:network   # also exercises the live research sources
npm run benchmark      # reproduce the compression benchmarks above
```

Live network sources are **opt-in** (`RUN_NETWORK_TESTS=1`) so the default suite is deterministic and CI-safe.

---

## Architecture

```
src/
  crusher.ts          # compression pipeline + budget escalation    ← headroom
  skeleton.ts         # code → signatures (TS compiler / ast-grep)
  textops.ts          # near-dedup (MinHash), json-sample, query focus
  ranking.ts          # BM25, Reciprocal Rank Fusion, MMR, clustering
  repomap.ts          # PageRank repo map within a token budget     ← aider
  community.ts        # modularity communities (Louvain + Leiden refinement)
  history.ts          # git co-change coupling, hotspots, diff ranges
  graphquery.ts       # find / neighbors / impact / change impact   ← LocAgent
  store.ts            # persistent reversible store + lifetime stats
  guard.ts            # path allowlist, secret-file filter, input size caps
  mapper.ts           # collect → extract → graph → cluster/analyze ← graphify
  astgrep.ts          # multi-language AST (Python/Go/Rust)         ← graphify
  recency_engine.ts   # parallel keyless source fetchers + fusion   ← last30days
  server.ts           # MCP server: 12 tools + 2 resource templates
  benchmark.ts        # reproducible compression benchmarks
  test-unit.ts        # deterministic offline unit tests
  test-client.ts      # MCP integration tests over stdio
```

Runtime dependencies: `@modelcontextprotocol/sdk`, `zod`, `gpt-tokenizer` (exact BPE counts), `typescript` (TS/JS AST), `@ast-grep/napi` + `@ast-grep/lang-{python,go,rust}` (multi-language AST). Networking uses the Node stdlib `fetch`. Summarization is local and extractive (host-LLM sampling is opt-in) — no ONNX, no model downloads.

---

## FAQ

**Do I need any API keys?**
No. Every research source is keyless/public, and compression + mapping are fully local.

**Which languages does the codebase mapper understand?**
TS/JS/TSX/JSX via the TypeScript compiler API. Python, Go, Rust via ast-grep (tree-sitter). Everything else falls back to regex. The summary's `ast=N` tells you how many files got a real AST.

**Is the compression lossy? Can I get the original back?**
Lossy steps exist (strip, dedupe, summarize, truncate), but every compression is stored under a `ref`. Call `retrieve_context` with that `ref` to recover the exact original. Refs are **persisted to disk** under `MESHMIND_HOME` (default `~/.meshmind`), so they survive restarts — retrieve a blob you compressed yesterday. LRU-bounded (default 500 entries — tune via `MESHMIND_CACHE_MAX`). If the disk is unavailable, the store falls back to in-memory for the session.

**A research source returned nothing / errored.**
Sources are fail-soft: a blocked or rate-limited source returns nothing instead of crashing the run. The result lists per-source errors so you know what was skipped.

**Does `summarize` send my data anywhere?**
No, by default it is local and extractive. Only with `summarizer: "host"` does it go to your own MCP client's LLM via MCP sampling, and it falls back to local if the client doesn't support that. See [`SECURITY.md`](SECURITY.md).

**Can it read files outside my project?**
By default it reads whatever path the agent gives it, with the privileges of the process. Set `MESHMIND_ALLOWED_ROOTS` to confine it to your project directories — see [Configuration](#configuration) and [`SECURITY.md`](SECURITY.md).

**Which Node versions are supported?**
Node 20 or newer.

**Why "MeshMind"?**
It meshes three separate context tools into one mind for your agent. 🕸️🧠

---

## Credits & License

MeshMind is MIT-licensed. Its three pillars are *conceptually* derived from
[graphify](https://github.com/safishamsi/graphify),
[headroom](https://github.com/chopratejas/headroom), and
[last30days-skill](https://github.com/mvanhorn/last30days-skill) — see
[`CREDITS.md`](CREDITS.md) for full attribution. Contributions welcome — see
[`CONTRIBUTING.md`](CONTRIBUTING.md).
