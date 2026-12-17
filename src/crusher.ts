/**
 * crusher.ts — Token-reduction pipeline (expanded).
 *
 * Conceptualized from `headroom`. No longer a single regex pass: a small
 * multi-algorithm pipeline with a reversible cache (CCR-style) and running
 * stats, mirroring headroom's compress / retrieve / stats surface.
 *
 * Algorithms (composable, applied in order where sensible):
 *   1. strip      — comments/docstrings (code) or HTML/markdown noise (web)
 *   2. whitespace — collapse blank-line runs + trailing space
 *   3. line-dedup — drop consecutive & global duplicate lines (logs/RAG)
 *   4. json-min   — minify embedded/standalone JSON
 *   5. json-sample — large JSON arrays → boundaries, errors, outliers (textops.ts)
 *   6. near-dedup — drop near-duplicate blocks via MinHash (textops.ts)
 *   7. focus      — keep blocks relevant to `query`, BM25 + knapsack (textops.ts)
 *   8. skeleton   — code only: collapse function bodies to `{ … }` (skeleton.ts)
 *   6. truncate   — first-K / last-K keep with an elision marker (Kneedle-ish)
 *
 * Reversible: every crush is stored under a short content ref; `retrieve(ref)`
 * returns the original. Losses are recoverable, not permanent.
 */

import { createHash } from "node:crypto";
import { encode, decode } from "gpt-tokenizer";
import { putOriginal, getOriginal, cachedRefCount, recordCrush, readLifetime } from "./store.js";
import { skeleton } from "./skeleton.js";
import { focusOnQuery, nearDedupe, sampleJson } from "./textops.js";

export type CrushMode = "code" | "web" | "auto";
export type Algorithm =
  | "strip"
  | "whitespace"
  | "line-dedup"
  | "json-min"
  | "json-sample"
  | "near-dedup"
  | "focus"
  | "skeleton"
  | "truncate"
  | "stopwords"
  | "summarize";

export interface CrushOptions {
  mode?: CrushMode;
  algorithms?: Algorithm[];
  /** truncate: keep first/last N lines when a payload exceeds maxLines. */
  maxLines?: number;
  keepFirst?: number;
  keepLast?: number;
  /** summarize: fraction of sentences to keep (0..1, default 0.3). */
  summaryRatio?: number;
  /** store original for reversible retrieval (default true). */
  reversible?: boolean;
  /** record a per-algorithm token breakdown in result.steps. */
  trackSteps?: boolean;
  /**
   * File extension hint (".py", ".ts", …) so `strip` knows which comment
   * syntax is real. Without it the syntax is inferred from the text.
   */
  language?: string;
  /** hard cap applied after the pipeline: head/tail token truncation. */
  maxTokens?: number;
  /** focus: keep the chunks most relevant to this query. */
  query?: string;
  /** focus: token budget for the kept chunks (default: relevance cut-off). */
  focusBudget?: number;
}

export interface CrushStep {
  algo: Algorithm;
  tokens: number;
  savedFromPrev: number;
}

export interface CrushResult {
  ref: string; // content ref for retrieve()
  text: string;
  mode: "code" | "web";
  algorithms: Algorithm[];
  originalChars: number;
  crushedChars: number;
  originalTokens: number;
  crushedTokens: number;
  savedTokens: number;
  savedPercent: number;
  /** per-algorithm breakdown (only when trackSteps/preview requested). */
  steps?: CrushStep[];
}

const DEFAULT_ALGOS: Algorithm[] = ["strip", "whitespace", "line-dedup", "json-min"];

/* ---- token count -------------------------------------------------------- */
/**
 * Exact token count via gpt-tokenizer (the cl100k/o200k BPE used by recent
 * OpenAI + broadly representative of modern LLM tokenizers). Falls back to a
 * char/word heuristic only if the encoder throws on pathological input.
 */
/**
 * The BPE merge loop is quadratic in the length of a single pre-token, and a
 * pre-token is an unbroken run of one character class. Ordinary text never
 * notices, but 1 MB of spaces (or `aaaa…`, or `&&&&…`) takes minutes. Cutting
 * such runs every MAX_RUN characters keeps encoding linear; the count can
 * drift by at most one token per cut, and only on input that pathological.
 */
const MAX_RUN = 256;

function charClass(code: number): number {
  if (code === 32 || (code >= 9 && code <= 13)) return 0; // whitespace
  if (code >= 48 && code <= 57) return 1; // digit
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127) return 2; // letter
  return 3; // punctuation / symbols
}

function safeEncode(text: string): number[] {
  const cuts: number[] = [];
  let run = 0;
  let prev = -1;
  for (let i = 0; i < text.length; i++) {
    const cls = charClass(text.charCodeAt(i));
    if (cls === prev) {
      if (++run >= MAX_RUN) {
        // never cut between the two halves of a surrogate pair
        const c = text.charCodeAt(i);
        if (c < 0xdc00 || c > 0xdfff) {
          cuts.push(i);
          run = 0;
        }
      }
    } else {
      prev = cls;
      run = 1;
    }
  }
  if (cuts.length === 0) return encode(text);
  const out: number[] = [];
  let start = 0;
  for (const cut of [...cuts, text.length]) {
    for (const tok of encode(text.slice(start, cut))) out.push(tok);
    start = cut;
  }
  return out;
}

export function countTokens(text: string): number {
  if (!text) return 0;
  try {
    return safeEncode(text).length;
  } catch {
    const words = (text.match(/[A-Za-z0-9_]+/g) || []).length;
    const punct = (text.match(/[^\sA-Za-z0-9_]/g) || []).length;
    return Math.max(1, words + Math.round(punct * 0.6));
  }
}

/** @deprecated retained for API compat — now an exact count, not an estimate. */
export const estimateTokens = countTokens;

/* ---- mode detection ----------------------------------------------------- */
const HTML_LANG_HINT = /<\/?(html|body|div|span|p|a|script|head|meta|nav|footer)\b/i;

function detectMode(text: string): "code" | "web" {
  if (HTML_LANG_HINT.test(text)) return "web";
  const codeSignals = (text.match(/[{};]|=>|\bfunction\b|\bimport\b|\bdef\b/g) || []).length;
  return codeSignals > 5 ? "code" : "web";
}

/* ---- linear-time delimiter stripping ------------------------------------ */
/**
 * Lazy regexes like /\/\*[\s\S]*?\*\// go quadratic when an opener never
 * closes: every `/*` rescans to the end of the input, so a hostile 1 MB file
 * of unclosed openers used to block the server for half a minute. These
 * scanners do the same job in a single pass.
 */
function removeDelimited(text: string, open: string, close: string, fill = ""): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = text.indexOf(open, i);
    if (start === -1) break;
    const end = text.indexOf(close, start + open.length);
    if (end === -1) break; // unterminated: keep the rest verbatim
    out += text.slice(i, start) + fill;
    i = end + close.length;
  }
  return out + text.slice(i);
}

/** Strip trailing spaces/tabs from every line (linear; /[ \t]+$/gm is not). */
function stripTrailingSpace(text: string): string {
  let out = "";
  let lineStart = 0;
  for (;;) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    let end = lineEnd;
    while (end > lineStart) {
      const c = text.charCodeAt(end - 1);
      if (c !== 32 && c !== 9) break;
      end--;
    }
    out += text.slice(lineStart, end);
    if (nl === -1) break;
    out += "\n";
    lineStart = nl + 1;
  }
  return out;
}

/** Remove Python triple-quoted blocks (`"""…"""` / `'''…'''`). */
function removeTripleQuoted(text: string): string {
  let out = "";
  let i = 0;
  const dead = new Set<string>(); // quote kinds with no closer left
  for (;;) {
    const d = dead.has('"""') ? -1 : text.indexOf('"""', i);
    const q = dead.has("'''") ? -1 : text.indexOf("'''", i);
    if (d === -1 && q === -1) break;
    const start = d === -1 ? q : q === -1 ? d : Math.min(d, q);
    const quote = text.slice(start, start + 3);
    const end = text.indexOf(quote, start + 3);
    if (end === -1) {
      dead.add(quote);
      continue;
    }
    out += text.slice(i, start);
    i = end + 3;
  }
  return out + text.slice(i);
}

/** Remove whole `<tag …>…</tag>` elements for the given tag names. */
function removeElements(html: string, tags: string[]): string {
  const lower = html.toLowerCase();
  const opener = new RegExp(`<(${tags.join("|")})\\b`, "gi");
  const dead = new Set<string>(); // tags with no closing tag left
  let out = "";
  let i = 0;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(html)) !== null) {
    const tag = m[1].toLowerCase();
    if (dead.has(tag)) continue;
    const close = `</${tag}>`;
    const end = lower.indexOf(close, m.index);
    if (end === -1) {
      dead.add(tag);
      continue;
    }
    out += html.slice(i, m.index) + " ";
    i = end + close.length;
    opener.lastIndex = i;
  }
  return out + html.slice(i);
}

/**
 * Markdown links → their label, images → nothing. Single pass with cached
 * bracket positions, so `[[[[…` can't trigger the rescans a regex would do.
 */
function stripMarkdownLinks(text: string): string {
  let out = "";
  let i = 0; // start of the text not yet copied to `out`
  let pos = 0; // where to look for the next "["
  let close = -1; // cached position of the next "]"
  let paren = -1; // cached position of the next ")"
  for (;;) {
    const start = text.indexOf("[", pos);
    if (start === -1) break;
    if (close <= start) {
      close = text.indexOf("]", start + 1);
      if (close === -1) break;
    }
    if (text.charCodeAt(close + 1) !== 40 /* ( */) {
      pos = start + 1;
      continue;
    }
    if (paren < close + 2) {
      paren = text.indexOf(")", close + 2);
      if (paren === -1) break;
    }
    const isImage = start > i && text.charCodeAt(start - 1) === 33; /* ! */
    const label = text.slice(start + 1, close);
    if (!isImage && label.length === 0) {
      pos = start + 1;
      continue;
    }
    out += text.slice(i, isImage ? start - 1 : start) + (isImage ? " " : label);
    i = pos = paren + 1;
  }
  return out + text.slice(i);
}

const BLOCK_TAG = /^\/?(p|div|br|li|tr|h[1-6]|section|article)\b/i;

/**
 * Replace every `<…>` tag in one pass: block-level tags become `block`,
 * everything else becomes `inline`. Linear, unlike /<[^>]+>/g on input full of
 * `<` with no closing `>`.
 */
export function replaceTags(html: string, inline = " ", block = inline): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = html.indexOf("<", i);
    if (start === -1) break;
    const end = html.indexOf(">", start + 1);
    if (end === -1) break; // no more complete tags
    if (end === start + 1) {
      out += html.slice(i, end + 1); // "<>" is not a tag
    } else {
      const isBlock = block !== inline && BLOCK_TAG.test(html.slice(start + 1, start + 12));
      out += html.slice(i, start) + (isBlock ? block : inline);
    }
    i = end + 1;
  }
  return out + html.slice(i);
}

/* ---- algorithm: strip --------------------------------------------------- */
/**
 * Which comment syntax a payload uses. Getting this wrong is destructive:
 * treating `#` as a comment in C-family code deletes `#include`, Rust
 * `#[derive]` and JS `#private` fields, and treating `//` as a comment in
 * Python deletes everything after a floor division.
 */
export type CommentStyle = "slash" | "hash" | "both";

const HASH_EXT = new Set([
  ".py",
  ".pyi",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".rb",
  ".pl",
  ".pm",
  ".r",
  ".jl",
  ".ex",
  ".exs",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".tf",
  ".nix",
  ".ps1",
  ".mk",
  ".dockerfile",
]);
const BOTH_EXT = new Set([".php"]);

/** Infer the comment syntax from a file extension, falling back to the text. */
export function commentStyle(text: string, language?: string): CommentStyle {
  const ext = language?.toLowerCase();
  if (ext) {
    if (HASH_EXT.has(ext)) return "hash";
    if (BOTH_EXT.has(ext)) return "both";
    if (/^\.[a-z0-9+]+$/.test(ext) && ext !== ".txt" && ext !== ".log") return "slash";
  }
  // Hard evidence that `#` is syntax, not a comment marker.
  if (/^[ \t]*#[ \t]*(include|define|ifn?def|endif|pragma|import|region|undef)\b/m.test(text))
    return "slash";
  if (/#!?\[/.test(text) || /\bthis\.#[A-Za-z_]/.test(text)) return "slash";
  if (/^#{2,6}\s/m.test(text)) return "slash"; // markdown headings
  let hash = 0;
  let slash = 0;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (/^#(?!!)(\s|$)/.test(t) || /^(def|class|elif|if|for|while|with)\b.*:$/.test(t)) hash++;
    else if (/^(fi|esac|done|then)$/.test(t)) hash++;
    else if (/^(\/\/|\/\*|\*\/|\*\s)/.test(t) || /[;{}]$/.test(t)) slash++;
  }
  return hash > slash ? "hash" : "slash";
}

export function crushCode(src: string, style: CommentStyle = commentStyle(src)): string {
  let out = src;
  if (style !== "hash") {
    out = removeDelimited(out, "/*", "*/");
    out = out.replace(/(^|\s)\/\/[^\n]*/g, "$1");
  }
  if (style !== "slash") {
    out = out.replace(/(^|\s)#[^\n!][^\n]*/g, "$1"); // keep shebang `#!`
    out = removeTripleQuoted(out);
  }
  out = stripTrailingSpace(out);
  out = out.replace(/([^\s])[ \t]{2,}/g, "$1 ");
  return out;
}

export function crushWeb(raw: string): string {
  let out = raw;
  out = removeElements(out, ["script", "style", "noscript", "template", "svg"]);
  out = removeElements(out, ["nav", "footer", "header", "aside", "form"]);
  out = removeDelimited(out, "<!--", "-->", " ");
  out = replaceTags(out, " ", "\n");

  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
    "&mdash;": "—",
    "&ndash;": "–",
  };
  out = out.replace(/&[a-z#0-9]+;/gi, (m) => entities[m.toLowerCase()] ?? " ");

  out = stripMarkdownLinks(out);
  out = out.replace(/^[ \t]*[#>*-]{1,}[ \t]+/gm, "");
  out = out.replace(/^[ \t]*[-=_*]{3,}[ \t]*$/gm, "");
  out = out.replace(/`{1,3}/g, "");
  out = out.replace(/[ \t]+/g, " ");
  return out;
}

/* ---- algorithm: whitespace --------------------------------------------- */
function collapseWhitespace(text: string): string {
  return text
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ---- algorithm: line-dedup --------------------------------------------- */
/**
 * Drops consecutive duplicate lines and globally-repeated noise lines (common
 * in logs / stack traces / RAG concatenations). Keeps first occurrence; appends
 * an "(xN)" count when a line repeats consecutively.
 */
function dedupeLines(text: string, mode: "code" | "web" = "web"): string {
  // In code, indentation is structure: `    }` followed by `  }` are two
  // different closers, and collapsing them into `}  (x2)` corrupts the block.
  // So code compares lines exactly and never folds punctuation-only lines.
  const keyOf = (line: string): string => {
    if (mode !== "code") return line.trim();
    return /[A-Za-z0-9]/.test(line) ? line.trimEnd() : "";
  };
  const lines = text.split("\n");
  const out: string[] = [];
  let prev: string | null = null;
  let run = 0;

  const flush = () => {
    if (prev === null) return;
    out.push(run > 1 ? `${prev}  (x${run})` : prev);
  };

  for (const line of lines) {
    const key = keyOf(line);
    if (key && prev !== null && key === keyOf(prev)) {
      run++;
    } else {
      flush();
      prev = line;
      run = 1;
    }
  }
  flush();
  return out.join("\n");
}

/* ---- algorithm: json-min ----------------------------------------------- */
/** Minify standalone-JSON payloads; leaves non-JSON untouched. */
function minifyJson(text: string): string {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return text;
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return text;
  }
}

/* ---- algorithm: stopwords ---------------------------------------------- */
/**
 * Prose-only filler removal: drops high-frequency function words that carry
 * little signal for an LLM skimming web/research text. Skips lines that look
 * like code (contain {};=>) to avoid corrupting snippets. Lossy but reversible
 * via the cache.
 */
const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "to",
  "in",
  "for",
  "and",
  "or",
  "but",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "on",
  "at",
  "by",
  "with",
  "as",
  "that",
  "this",
  "these",
  "those",
  "it",
  "its",
  "from",
  "into",
  "than",
  "then",
  "so",
  "such",
  "very",
  "just",
  "also",
  "about",
  "over",
  "out",
  "up",
  "down",
]);
function dropStopwords(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (/[{};]|=>/.test(line)) return line; // looks like code — leave intact
      return line
        .replace(/\b[A-Za-z]+\b/g, (w) => (STOPWORDS.has(w.toLowerCase()) ? "" : w))
        .replace(/ {2,}/g, " ")
        .replace(/ +([.,;:!?])/g, "$1");
    })
    .join("\n");
}

/* ---- algorithm: summarize (extractive) ---------------------------------- */
/**
 * Dependency-free extractive summarizer (TextRank-lite). Scores sentences by
 * content-word frequency + a lead-position bonus, keeps the top `ratio`, and
 * restores original order. This is the "free, no-ONNX" semantic compression:
 * it keeps the salient sentences instead of running a learned model. For an
 * *abstractive* summary the server delegates to the host LLM via MCP sampling
 * (see server.ts); this is the guaranteed local fallback.
 */
function summarizeExtractive(text: string, ratio: number): string {
  const sentences = text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (sentences.length <= 3) return text.trim();

  // Content-word frequencies (skip stopwords + very short tokens).
  const freq = new Map<string, number>();
  for (const s of sentences) {
    for (const w of s.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      if (w.length < 3 || STOPWORDS.has(w)) continue;
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }
  const maxFreq = Math.max(1, ...freq.values());

  const scored = sentences.map((s, i) => {
    const words = s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const content = words.filter((w) => w.length >= 3 && !STOPWORDS.has(w));
    const freqScore =
      content.reduce((a, w) => a + (freq.get(w) ?? 0) / maxFreq, 0) / Math.max(1, content.length);
    const positionBonus = i < 2 ? 0.25 : 0; // lead sentences matter
    const lengthPenalty = words.length < 4 ? -0.3 : 0; // skip fragments
    return { i, s, score: freqScore + positionBonus + lengthPenalty };
  });

  const keep = Math.max(3, Math.round(sentences.length * ratio));
  const chosen = new Set(
    [...scored]
      .sort((a, b) => b.score - a.score)
      .slice(0, keep)
      .map((x) => x.i),
  );
  return scored
    .filter((x) => chosen.has(x.i))
    .map((x) => x.s)
    .join(" ");
}

/* ---- algorithm: truncate ----------------------------------------------- */
function truncateKeep(text: string, maxLines: number, keepFirst: number, keepLast: number): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;
  const head = lines.slice(0, keepFirst);
  const tail = lines.slice(lines.length - keepLast);
  const elided = lines.length - keepFirst - keepLast;
  return [...head, `… [meshmind elided ${elided} lines] …`, ...tail].join("\n");
}

/* ---- hard cap: token-level truncation ----------------------------------- */
/**
 * Last-resort cap for budget mode. Line-based truncation can't get under a
 * budget when the payload is a few enormous lines (minified JSON, a one-line
 * log dump), so this cuts on token boundaries instead: keep the head and the
 * tail, drop the middle, and say how much went missing.
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  const tokens = safeEncode(text);
  if (tokens.length <= maxTokens) return text;
  let budget = Math.max(1, Math.floor(maxTokens));
  for (let attempt = 0; attempt < 6; attempt++) {
    const marker = `\n… [meshmind elided ${tokens.length - budget} tokens] …\n`;
    const room = budget - safeEncode(marker).length;
    let out: string;
    if (room < 8) {
      out = decode(tokens.slice(0, budget)); // too small for a marker: head only
    } else {
      const head = Math.ceil(room * 0.6);
      const tail = room - head;
      out = decode(tokens.slice(0, head)) + marker + decode(tokens.slice(tokens.length - tail));
    }
    out = out.trim();
    const got = countTokens(out);
    if (got <= maxTokens) return out;
    // A cut through a multi-byte character can re-encode slightly longer.
    budget = Math.max(1, budget - (got - maxTokens) - 1);
  }
  return decode(tokens.slice(0, 1));
}

/* ---- reversible store + stats ------------------------------------------ */
/**
 * Originals + lifetime stats are persisted to disk via store.ts (survives
 * restarts, LRU-bounded by MESHMIND_CACHE_MAX). A small in-memory counter
 * tracks *this session* on top of the persisted lifetime totals.
 */
const SESSION = {
  calls: 0,
  originalTokens: 0,
  crushedTokens: 0,
  get savedTokens() {
    return this.originalTokens - this.crushedTokens;
  },
  get savedPercent() {
    return this.originalTokens > 0
      ? Math.round((this.savedTokens / this.originalTokens) * 1000) / 10
      : 0;
  },
};

function refFor(text: string): string {
  return "cf_" + createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Retrieve the original text for a crush ref, or null if unknown/evicted. */
export function retrieve(ref: string): string | null {
  return getOriginal(ref);
}

export interface CrusherStats {
  calls: number;
  originalTokens: number;
  crushedTokens: number;
  savedTokens: number;
  savedPercent: number;
  cachedRefs: number;
}

export interface CrusherStatsReport {
  session: CrusherStats;
  lifetime: CrusherStats & { firstSeen: string; lastSeen: string };
}

function pct(orig: number, crushed: number): number {
  return orig > 0 ? Math.round(((orig - crushed) / orig) * 1000) / 10 : 0;
}

export function stats(): CrusherStatsReport {
  const refs = cachedRefCount();
  const life = readLifetime();
  return {
    session: {
      calls: SESSION.calls,
      originalTokens: SESSION.originalTokens,
      crushedTokens: SESSION.crushedTokens,
      savedTokens: SESSION.savedTokens,
      savedPercent: SESSION.savedPercent,
      cachedRefs: refs,
    },
    lifetime: {
      calls: life.calls,
      originalTokens: life.originalTokens,
      crushedTokens: life.crushedTokens,
      savedTokens: life.originalTokens - life.crushedTokens,
      savedPercent: pct(life.originalTokens, life.crushedTokens),
      cachedRefs: refs,
      firstSeen: life.firstSeen,
      lastSeen: life.lastSeen,
    },
  };
}

/* ---- single algorithm application -------------------------------------- */
function applyAlgo(
  text: string,
  algo: Algorithm,
  mode: "code" | "web",
  opts: CrushOptions,
): string {
  switch (algo) {
    case "strip":
      return mode === "code" ? crushCode(text, commentStyle(text, opts.language)) : crushWeb(text);
    case "whitespace":
      return collapseWhitespace(text);
    case "line-dedup":
      return dedupeLines(text, mode);
    case "json-min":
      return minifyJson(text);
    case "skeleton":
      return mode === "code" ? skeleton(text, opts.language) : text;
    case "json-sample":
      return sampleJson(text);
    case "near-dedup":
      return nearDedupe(text);
    case "focus":
      return opts.query
        ? focusOnQuery(text, opts.query, { budgetTokens: opts.focusBudget, countTokens })
        : text;
    case "truncate":
      return truncateKeep(text, opts.maxLines ?? 200, opts.keepFirst ?? 40, opts.keepLast ?? 40);
    case "stopwords":
      return dropStopwords(text);
    case "summarize":
      return summarizeExtractive(text, opts.summaryRatio ?? 0.3);
    default:
      return text;
  }
}

/* ---- main pipeline ------------------------------------------------------ */
export function crush(input: string, options: CrushMode | CrushOptions = "auto"): CrushResult {
  const opts: CrushOptions = typeof options === "string" ? { mode: options } : options;
  const mode: "code" | "web" = !opts.mode || opts.mode === "auto" ? detectMode(input) : opts.mode;
  const algos = opts.algorithms ?? DEFAULT_ALGOS;
  const reversible = opts.reversible !== false;
  const trackSteps = opts.trackSteps === true;

  const originalTokens = countTokens(input);
  let text = input;
  const steps: CrushStep[] = [];
  let prevTokens = originalTokens;

  for (const algo of algos) {
    text = applyAlgo(text, algo, mode, opts);
    if (trackSteps) {
      const t = countTokens(text.trim());
      steps.push({ algo, tokens: t, savedFromPrev: Math.max(0, prevTokens - t) });
      prevTokens = t;
    }
  }
  text = text.trim();
  if (opts.maxTokens && opts.maxTokens > 0) {
    text = truncateToTokens(text, opts.maxTokens);
    if (trackSteps) {
      const t = countTokens(text);
      steps.push({ algo: "truncate", tokens: t, savedFromPrev: Math.max(0, prevTokens - t) });
    }
  }

  const ref = refFor(input);
  if (reversible) putOriginal(ref, { original: input, mode, at: new Date().toISOString() });

  const crushedTokens = countTokens(text);

  // session + persisted lifetime accounting (skip both for preview runs)
  if (reversible) {
    SESSION.calls++;
    SESSION.originalTokens += originalTokens;
    SESSION.crushedTokens += crushedTokens;
    recordCrush(originalTokens, crushedTokens);
  }

  return {
    ref,
    text,
    mode,
    algorithms: algos,
    originalChars: input.length,
    crushedChars: text.length,
    originalTokens,
    crushedTokens,
    savedTokens: Math.max(0, originalTokens - crushedTokens),
    savedPercent: pct(originalTokens, crushedTokens),
    ...(trackSteps ? { steps } : {}),
  };
}

/**
 * Preview a crush without persisting a ref or touching stats. Always returns a
 * per-algorithm `steps` breakdown so an agent can see *why* it landed where it
 * did before committing.
 */
export function preview(input: string, options: CrushMode | CrushOptions = "auto"): CrushResult {
  const opts: CrushOptions = typeof options === "string" ? { mode: options } : options;
  return crush(input, { ...opts, reversible: false, trackSteps: true });
}

export interface BudgetResult extends CrushResult {
  targetTokens: number;
  hitBudget: boolean;
  /** human-readable escalation log, one line per stage tried. */
  escalation: string[];
}

/**
 * "Tell me how many tokens I have; I'll get you there." Progressively escalates
 * the pipeline until the output fits `targetTokens` (or we run out of moves):
 *
 *   stage 1  strip + whitespace + line-dedup + json-min   (lossless-ish)
 *   stage 1b + skeleton (code only)                       (bodies → `{ … }`)
 *   stage 2  + stopwords                                  (prose filler)
 *   stage 3  + summarize at shrinking ratios              (extractive)
 *   stage 4  + truncate to a computed line budget         (line cap)
 *   stage 5  + head/tail token truncation                 (hard cap)
 *
 * Stops at the first stage under budget. The final result is persisted (a real
 * ref you can retrieve) unless reversible:false was passed.
 */
export function crushToBudget(
  input: string,
  targetTokens: number,
  options: CrushMode | CrushOptions = "auto",
): BudgetResult {
  const opts: CrushOptions = { ...(typeof options === "string" ? { mode: options } : options) };
  const mode: "code" | "web" = !opts.mode || opts.mode === "auto" ? detectMode(input) : opts.mode;
  const escalation: string[] = [];

  // Stages, cheapest loss first. With a query, relevance selection comes
  // first: it keeps the right blocks whole instead of shrinking everything.
  // For code, collapsing bodies keeps every name and signature and saves far
  // more than dropping stopwords.
  const base: Algorithm[] = ["strip", "whitespace", "line-dedup", "json-min"];
  const focus: Algorithm[] = opts.query ? ["focus"] : [];
  const dedup: Algorithm[] = ["json-sample", "near-dedup"];
  const core: Algorithm[] = [
    ...base,
    ...focus,
    ...dedup,
    ...(mode === "code" ? ["skeleton" as const] : []),
  ];
  const stages: Algorithm[][] = [base];
  if (focus.length) stages.push([...base, ...focus]);
  stages.push([...base, ...focus, ...dedup]);
  if (mode === "code") stages.push(core);
  stages.push([...core, "stopwords"], [...core, "stopwords", "summarize"]);
  if (opts.query && opts.focusBudget == null) {
    opts.focusBudget = Math.max(1, Math.floor(targetTokens * 0.9));
  }

  let chosen: CrushResult | null = null;
  let winnerOpts: CrushOptions = { ...opts, mode };
  for (const algos of stages) {
    const stageOpts: CrushOptions = { ...opts, mode, algorithms: algos };
    const r = crush(input, { ...stageOpts, reversible: false });
    escalation.push(`[${algos.join(",")}] → ${r.crushedTokens} tok`);
    chosen = r;
    winnerOpts = stageOpts;
    if (r.crushedTokens <= targetTokens) break;
  }

  // Stage 4: still over budget → truncate to a line count that fits. Estimate
  // tokens-per-line, then iterate: token/line is uneven, so tighten the budget
  // until the output is actually under target (bounded retries, hard floor).
  if (chosen && chosen.crushedTokens > targetTokens) {
    const algos: Algorithm[] = [...core, "summarize", "truncate"];
    const lines = chosen.text.split("\n");
    const perLine = chosen.crushedTokens / Math.max(1, lines.length);
    let lineBudget = Math.max(4, Math.floor(targetTokens / Math.max(0.5, perLine)));

    for (let attempt = 0; attempt < 8; attempt++) {
      const keep = Math.max(1, Math.floor(lineBudget / 2));
      winnerOpts = {
        ...opts,
        mode,
        algorithms: algos,
        maxLines: lineBudget,
        keepFirst: keep,
        keepLast: keep,
      };
      const r = crush(input, { ...winnerOpts, reversible: false });
      escalation.push(`[+truncate maxLines=${lineBudget}] → ${r.crushedTokens} tok`);
      chosen = r;
      if (r.crushedTokens <= targetTokens || lineBudget <= 4) break;
      // overshoot → shrink proportionally (plus a margin for the elision marker)
      const ratio = targetTokens / Math.max(1, r.crushedTokens);
      lineBudget = Math.max(4, Math.floor(lineBudget * ratio * 0.85));
    }
  }

  // Stage 5: line-based truncation bottoms out when the payload is a handful of
  // very long lines. Cut on token boundaries so the budget is always honoured.
  if (chosen && chosen.crushedTokens > targetTokens) {
    winnerOpts = { ...winnerOpts, maxTokens: targetTokens };
    const r = crush(input, { ...winnerOpts, reversible: false });
    escalation.push(`[+token cap ${targetTokens}] → ${r.crushedTokens} tok`);
    chosen = r;
  }

  // Re-run the exact winning pipeline once with persistence (so the ref is real).
  const persisted = opts.reversible === false ? chosen! : crush(input, winnerOpts);

  return {
    ...persisted,
    targetTokens,
    hitBudget: persisted.crushedTokens <= targetTokens,
    escalation,
  };
}
