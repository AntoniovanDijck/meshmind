# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

_Nothing yet._

## [1.5.0] - 2026-12-18

The code graph becomes a workspace: navigation tools, git history, real
communities and an incremental index.

### Added

- **`find_symbol`, `get_neighbors`, `impact`, `detect_changes` tools**
  (`src/graphquery.ts`), the search/traverse/retrieve tool set LocAgent showed
  agents localize code with. `impact` groups dependents by depth and adds
  files that co-change in git; `detect_changes` maps `git diff` line ranges to
  the functions they touch, then takes their impact.
- **Git history in `scan_local_codebase`** (`src/history.ts`): co-change
  coupling over the last 500 non-merge commits (bulk commits of > 30 files
  ignored), flagged as hidden when no import or call links the pair, and
  hotspots (commits × lines). `history: false` skips it.
- **Incremental index**: per-file extractions persist under
  `MESHMIND_HOME/cache/graphs`; rescans parse only files whose size or mtime
  changed. `MESHMIND_INDEX=0` disables it.
- **MCP resources** `meshmind://repo-map/{root}` and
  `meshmind://communities/{root}` for repos scanned in the session.

### Changed

- **Communities** come from modularity optimisation (Louvain local moves with
  Leiden's connected-community refinement, deterministic) instead of
  connected components, which put every file of a connected repo in one
  community.
- **TS/JS call edges resolve through imports.** A call links to the module
  its name was imported from (named, default, namespace, `await import()`);
  method calls on other objects (`str.match()`) no longer create edges to an
  unrelated `match` symbol elsewhere in the project.

## [1.4.0] - 2026-12-18

Everything fits a budget, and the benchmark now measures whether the facts
survive, not only how many tokens were saved.

### Added

- **`repo_map` tool** (`src/repomap.ts`): a ranked map of a repository's
  signatures within a token budget. PageRank over the file reference graph,
  rank handed to the symbols other files use (Aider's approach); `focus`
  makes it personalized PageRank around the files being edited.
- **`query` parameter** on `get_optimized_context` and `crush_file`, and a
  `focus` algorithm: BM25-scored block selection that keeps relevant blocks
  whole; with `targetTokens` a greedy knapsack fills the budget. Logs are
  split into line groups so a needle in one long log can be found.
- **`near-dedup` algorithm**: MinHash + LSH over word shingles drops blocks
  that are near-copies of earlier ones. RAG fixture: 18,000 → 102 tokens.
- **`json-sample` algorithm**: large JSON arrays keep their boundaries,
  error-looking items and > 3σ numeric outliers, with a count of what was
  omitted. 2k-object fixture: 149,998 → 266 tokens.
- Budget mode escalates through query focus, JSON sampling and near-dedup
  before skeleton, stopwords and summarization.
- **Trending terms** in research: entities with at least twice the daily
  mention rate in the last 7 days compared with earlier in the window.
- **Research cache**: results are kept for `MESHMIND_RESEARCH_TTL` seconds
  (default 3600) under `MESHMIND_HOME`; `fresh: true` bypasses it. Runs
  where every source failed are not cached.
- **Fact-retention benchmark**: planted facts per fixture, counted after each
  pipeline, next to the existing savings table.

## [1.3.0] - 2026-12-18

Ideas from the research write-up: compression that knows what code is, and
research ranking from the retrieval literature.

### Added

- **`skeleton` compression algorithm** (`src/skeleton.ts`): keeps imports,
  types, classes and signatures, collapses function bodies to `{ … }`
  (Python: `...`). TS/JS via the TypeScript compiler API, Python/Go/Rust via
  ast-grep, other brace languages via a conservative brace matcher that bails
  out on unbalanced input. Saves ~85% on this repo's source.
- Budget mode uses `skeleton` as the first lossy step for code, before
  stopwords and summarization.
- **Structured output** (`outputSchema` + `structuredContent`) for
  `scan_local_codebase`, `research_last_30_days` and `context_stats`.
- `summarizer: "local" | "host"` option on `get_optimized_context`.

### Changed

- **Summarization is local by default.** The 2026-07-28 MCP spec deprecates
  Sampling, so `summarize: true` now runs the extractive summarizer in-process.
  Host-LLM summaries via sampling are opt-in with `summarizer: "host"` and
  still fall back to local.
- **Research ranking** (`src/ranking.ts`): BM25 + coverage relevance,
  engagement as a percentile within each source, recency and corroboration,
  merged with Reciprocal Rank Fusion and diversified with MMR. Before, raw
  scores were added across sources, so a popular GitHub repo outranked a
  relevant post regardless of topic.
- Theme clustering is union-find on pairwise title similarity, so it no longer
  depends on the order sources answered in.

## [1.2.0] - 2026-12-17

Security and correctness pass. No tools were added or removed.

### Security

- **Path traversal in `retrieve_context`** — a `ref` was joined straight into a
  file path, so `../../x` could read any `*.json` file the process could reach.
  Refs must now match `cf_` + 16 hex characters.
- **`MESHMIND_ALLOWED_ROOTS`** — opt-in allowlist of directories for every
  `path` / `filePath` argument (symlinks resolved before the check).
- **Persistent store is owner-only** — `~/.meshmind` is created `0700` and
  originals `0600` (was world-readable under a default umask).
- **Denial of service on hostile input** — several regexes and the BPE tokenizer
  were quadratic: 1 MB of unclosed `/*`, `<!--`, `[`, blank lines, or a single
  repeated character blocked the server for 30 seconds to many minutes. All of
  these now run in well under a second.
- **Input caps** — `text` and files are limited to `MESHMIND_MAX_INPUT_BYTES`
  (default 5 MB); research responses to 4 MB; `maxFiles`, `windowDays`,
  `perSource`, and `topic` are bounded.
- `crush_file` / `filePath` refuse credential-shaped files (`.env`, private
  keys, `~/.ssh`, `~/.aws`, `.npmrc`, …); the mapper's filter covers the same
  list.
- Research output is labelled as untrusted third-party content and only
  `http(s)` links are passed on.
- Dependencies: `@modelcontextprotocol/sdk` 1.29 → 1.32, `zod` 3 → 4, plus
  transitive updates. `npm audit` went from 21 findings (2 critical, 6 high) to
  0.
- Docker image runs as the unprivileged `node` user.

### Fixed

- `strip` no longer destroys code: `#` was treated as a comment in every
  language, deleting C `#include`/`#define`, Rust `#[attributes]` and JS
  `#private` fields, and `//` was treated as a comment in Python, deleting
  everything after a floor division. Comment syntax now follows the file
  extension (or is inferred from the text).
- `line-dedup` no longer folds differently-indented closing braces into
  `}  (x2)` in code. As a side effect, pretty-printed JSON now survives to the
  `json-min` step (benchmark: 2.7% → 40% saved).
- Budget mode always meets `targetTokens`: a final head/tail token cap handles
  payloads that are a few enormous lines, where line truncation hit a floor.
- Research dedupe dropped the whole query string, so every Hacker News
  discussion link (`item?id=…`) and every YouTube video (`watch?v=…`) collapsed
  into a single result. Only tracking parameters are stripped now.
- The Reddit RSS fallback, Lobsters, and Lemmy ignored `windowDays`; the web
  source now passes a date filter too.
- Tool failures set `isError: true` instead of returning an error as normal
  text; a missing scan directory is an error rather than an empty map.
- `get_optimized_context` rejects `text` and `filePath` together (it silently
  used the file).
- The server reports the version from `package.json` instead of a hardcoded
  string.
- The mapper follows dynamic `import()`; it no longer keeps every scanned
  file's content in memory; Mermaid export uses collision-free ids and
  disambiguates files that share a basename.

### Changed

- **Node 20 or newer is required** (Node 18 is end-of-life). CI runs on
  Node 20/22/24.
- All tools declare MCP annotations (`readOnlyHint`, `openWorldHint`, …).
- Test and benchmark files are no longer shipped in the npm package.
- README: the security section claimed nothing was stored on disk, which has
  been untrue since 1.1.0; example outputs now match what the tools return.

## [1.1.0] - 2026-06-16

Compression-first release. Token compression is now the headline capability,
with persistence, a budget interface, and real benchmarks.

### Added

- **Persistent reversible store** (`src/store.ts`) — originals and lifetime
  savings now persist to disk under `MESHMIND_HOME` (default `~/.meshmind`), so
  a `ref` survives process restarts and stats accumulate across sessions.
  Dependency-free (plain JSON files), LRU-bounded, and fail-soft to in-memory if
  the disk is unavailable.
- **Token-budget mode** — `get_optimized_context` and `crush_file` accept
  `targetTokens`; MeshMind progressively escalates the pipeline (lossless-ish →
  stopwords → summarize → truncate) until the output fits, and reports the
  escalation log. "Tell it how many tokens you have; it gets you there."
- **`crush_file` tool** — read a file and compress it (optionally to a budget)
  in a single call.
- **Preview mode** — `preview: true` returns a per-algorithm savings breakdown
  without storing a ref or touching stats.
- **`context_stats` now reports `session` + `lifetime`** totals (calls, tokens,
  percent saved, cached refs, first/last seen).
- **Benchmark harness** (`npm run benchmark`) — reproducible compression
  benchmarks on representative payloads (logs, JSON, HTML, source, RAG) with
  exact BPE tokens, percent saved, timings, and budget-mode accuracy.

### Changed

- `stats()` now returns `{ session, lifetime }` instead of a flat object.
- Server version bumped to 1.1.0; tool count is now 7.

## [1.0.0] - 2026-06-15

Initial public release — [`meshmind` on npm](https://www.npmjs.com/package/meshmind).
A single MCP server merging three context-engineering pillars.

### Added

- **`scan_local_codebase` / `export_codebase_graph`** — dependency graph with
  real AST extraction (TypeScript compiler API for TS/JS, ast-grep for
  Python/Go/Rust), inferred call graph with `EXTRACTED/INFERRED/AMBIGUOUS`
  confidence labels, community clustering, and structural analysis (hub nodes,
  import cycles, orphans). Mermaid + JSON export. *(← graphify)*
- **`research_last_30_days`** — recency research across 12 keyless sources
  (Hacker News, Reddit, GitHub, GitHub Issues, Web, Lobsters, Bluesky, Stack
  Overflow, Lemmy, Dev.to, Mastodon, YouTube) with relevance reranking, dedupe,
  algorithmic entity extraction, and cross-source theme fusion. Fail-soft per
  source. *(← last30days-skill)*
- **`get_optimized_context` / `retrieve_context` / `context_stats`** — reversible
  token compression with exact BPE counts (`gpt-tokenizer`), composable
  algorithms (strip, whitespace, line-dedup, json-min, truncate, stopwords,
  summarize), host-LLM abstractive summarization via MCP sampling with an
  extractive fallback, an LRU-bounded cache, and cumulative savings stats.
  *(← headroom)*
- Deterministic offline test suite plus opt-in live network tests, GitHub
  Actions CI on Node 18/20/22, MIT license, attribution (`CREDITS.md`), and a
  security policy (`SECURITY.md`).
- ESLint (flat config) + Prettier with `lint` / `format` / `format:check`
  scripts, enforced in CI; `CONTRIBUTING.md` and `CODE_OF_CONDUCT.md`.

[Unreleased]: https://github.com/AntoniovanDijck/meshmind/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/AntoniovanDijck/meshmind/compare/v1.1.0...v1.2.0
[1.0.0]: https://github.com/AntoniovanDijck/meshmind/releases/tag/v1.0.0
