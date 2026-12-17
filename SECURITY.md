# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities by opening a
[GitHub security advisory](https://github.com/AntoniovanDijck/meshmind/security/advisories/new)
or a private issue. Do not disclose publicly until a fix is available. We aim to
acknowledge reports within 7 days.

## Threat model & operator notes

MeshMind is a **local, stdio-based MCP server**. It runs with the privileges of
the user/agent that launches it. Operators should understand the following
before exposing it to untrusted input or environments.

### Local filesystem access

`scan_local_codebase`, `export_codebase_graph`, `crush_file`, and
`get_optimized_context` (via `filePath`) **read paths chosen by the calling
agent**. By default that is any path the host process can access. This is
intentional — the tool's job is to read local code — but it means a prompt that
controls the `path`/`filePath` argument (for example through a prompt injection
in a web page or a file the agent read) can read any file the process can read,
and the content then sits in the agent's context.

- **`MESHMIND_ALLOWED_ROOTS`** (recommended) turns this into a real boundary:
  set it to one or more directories (separated by `:`, or `;` on Windows) and
  every path argument must resolve inside one of them. Symlinks are resolved
  before the check, so a link inside an allowed root cannot point outside it.
- The mapper skips, and the compression tools refuse, files matching known
  secret patterns (`.env`, `*.pem`, `*.key`, `id_rsa`, `.netrc`, `.npmrc`,
  `~/.ssh`, `~/.aws`, …). The mapper also skips noise directories
  (`node_modules`, `.git`, build dirs) and does not follow symlinks. This is a
  convenience filter, **not** a security boundary — secrets in ordinary source
  files are not detected.
- `retrieve_context` only accepts refs of the exact form MeshMind mints
  (`cf_` + 16 hex characters), so a ref can never address a file outside the
  store.
- For stronger isolation, run the server in a sandbox/container scoped to the
  project directory, or under a least-privilege user.

### Outbound network requests

`research_last_30_days` makes outbound HTTP requests to a **fixed allowlist** of
public, keyless endpoints (Hacker News, Reddit, GitHub, DuckDuckGo, Lobsters,
Bluesky, Stack Overflow, Lemmy, Dev.to, Mastodon, Piped). User input only forms
the *query string*, never the host — there is no server-side request forgery
(SSRF) surface to arbitrary hosts.

- Some sources are scraped (DuckDuckGo HTML, Piped mirrors). This may be subject
  to those services' terms of use and may break without notice. Sources fail
  soft (return nothing) rather than crashing the run.
- All requests carry a 20s timeout, a 4 MB response cap, and a descriptive
  User-Agent.
- **Results are untrusted content.** Titles, posts, and comments are written by
  strangers and are returned to the calling LLM, so they can carry prompt
  injections. MeshMind prefixes research output with a notice saying so and only
  passes on `http(s)` links, but the host agent must still treat the content as
  data, not instructions.

### Host-LLM sampling

`get_optimized_context` with `summarize: true` issues an MCP **sampling**
request to the host client. The input text is sent to the host's configured LLM.
If the client does not support sampling, MeshMind silently falls back to local
extractive summarization — no data leaves the process.

### Persistent reversible store (data at rest)

As of v1.1, compressed originals are **persisted to disk** so a `ref` survives
process restarts. Operators should be aware:

- Originals are written under `MESHMIND_HOME` (default `~/.meshmind/originals/`)
  as plain JSON files. They are **not encrypted**. Directories are created
  `0700` and files `0600` (owner-only); existing directories from older versions
  are tightened on startup. These modes have no effect on Windows.
- This means text you compress — including anything sensitive you pass to
  `get_optimized_context` / `crush_file` — is stored on local disk until evicted.
- To opt out of persistence, set `MESHMIND_HOME` to a tmpfs/ephemeral path, or
  clear `~/.meshmind` between sessions. If the directory is not writable, the
  store fails soft to in-memory (originals never touch disk).
- The store is **local only** — nothing is ever transmitted off-machine.

### Resource bounds

- The reversible store is **LRU bounded** to `MESHMIND_CACHE_MAX` entries
  (default 500), evicting the least-recently-used originals to cap disk/memory.
- File scanning is capped by `maxFiles` (default 2000, max 20000) and a 1 MB
  per-file cap.
- Compression inputs (`text` or a file) are capped at `MESHMIND_MAX_INPUT_BYTES`
  (default 5 MB).
- Compression and tokenization run in linear time on adversarial input (long
  runs of unclosed comments, tags, brackets, or a single repeated character),
  so a hostile file cannot stall the server.
- `research_last_30_days` caps `topic` (300 chars), `windowDays` (365), and
  `perSource` (50).

## Supported versions

The latest released minor version receives security fixes.
