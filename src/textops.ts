/**
 * textops.ts — Content-aware compression steps that need more than a regex:
 *
 *   - nearDedupe   MinHash + LSH over word shingles (Broder 1997): drops
 *                  chunks that are near-copies of an earlier chunk, the
 *                  common case in RAG concatenations and repeated log blocks.
 *   - sampleJson   Statistical sampling of large JSON arrays: keep the
 *                  schema, the boundaries, error-looking items and numeric
 *                  outliers, and say how many similar items were dropped
 *                  (the idea behind headroom's SmartCrusher).
 *   - focusOnQuery Query-aware chunk selection: score chunks with BM25 against
 *                  a query and keep the best ones under a token budget, in
 *                  original order (LongCodeZip's coarse stage, without a model).
 *
 * All steps are deterministic and reversible through the crusher's ref store.
 */

import { createHash } from "node:crypto";
import { bm25 } from "./ranking.js";

/* ---- chunking ------------------------------------------------------------ */

/** Split on blank lines; consecutive tiny blocks are merged up to `minChars`. */
export function chunkText(text: string, minChars = 0): string[] {
  const blocks = text.split(/\n[ \t]*\n/);
  if (minChars <= 0) return blocks;
  const out: string[] = [];
  let cur = "";
  for (const b of blocks) {
    cur = cur ? `${cur}\n\n${b}` : b;
    if (cur.length >= minChars) {
      out.push(cur);
      cur = "";
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Words for matching: lowercase, camelCase and snake_case split apart. */
export function wordsOf(s: string): string[] {
  return (
    s
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  ).filter((w) => w.length > 1);
}

/* ---- MinHash near-duplicate removal ------------------------------------- */

const NUM_HASHES = 64;
const BANDS = 16; // 16 bands × 4 rows: pairs with Jaccard ≳ 0.5 become candidates

function hash32(s: string, seed: number): number {
  // FNV-1a with a seed mixed in; fast and good enough for shingling.
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function shingles(text: string, k = 3): Set<string> {
  const w = wordsOf(text);
  const out = new Set<string>();
  if (w.length < k) {
    if (w.length) out.add(w.join(" "));
    return out;
  }
  for (let i = 0; i + k <= w.length; i++) out.add(w.slice(i, i + k).join(" "));
  return out;
}

function minhash(sh: Set<string>): Uint32Array {
  const sig = new Uint32Array(NUM_HASHES).fill(0xffffffff);
  for (const s of sh) {
    for (let i = 0; i < NUM_HASHES; i++) {
      const v = hash32(s, i * 0x9e3779b1);
      if (v < sig[i]) sig[i] = v;
    }
  }
  return sig;
}

function sigSimilarity(a: Uint32Array, b: Uint32Array): number {
  let same = 0;
  for (let i = 0; i < NUM_HASHES; i++) if (a[i] === b[i]) same++;
  return same / NUM_HASHES;
}

/**
 * Remove chunks whose estimated Jaccard similarity to an earlier kept chunk is
 * at least `threshold`. Short chunks (< 8 words) are always kept: there is too
 * little text to call them duplicates of anything.
 */
export function nearDedupe(text: string, threshold = 0.8): string {
  const chunks = chunkText(text);
  if (chunks.length < 2) return text;
  const sigs: (Uint32Array | null)[] = chunks.map((c) =>
    wordsOf(c).length >= 8 ? minhash(shingles(c)) : null,
  );
  const rows = NUM_HASHES / BANDS;
  const buckets = new Map<string, number[]>();
  const kept: string[] = [];
  let dropped = 0;
  for (let i = 0; i < chunks.length; i++) {
    const sig = sigs[i];
    if (!sig) {
      kept.push(chunks[i]);
      continue;
    }
    const keys: string[] = [];
    const candidates = new Set<number>();
    for (let b = 0; b < BANDS; b++) {
      const key = `${b}:${Array.from(sig.subarray(b * rows, (b + 1) * rows)).join(",")}`;
      keys.push(key);
      for (const j of buckets.get(key) ?? []) candidates.add(j);
    }
    let dup = false;
    for (const j of candidates) {
      if (sigSimilarity(sig, sigs[j]!) >= threshold) {
        dup = true;
        break;
      }
    }
    if (dup) {
      dropped++;
      continue;
    }
    kept.push(chunks[i]);
    for (const key of keys) {
      const list = buckets.get(key);
      if (list) list.push(i);
      else buckets.set(key, [i]);
    }
  }
  if (dropped === 0) return text;
  return `${kept.join("\n\n")}\n\n[meshmind removed ${dropped} near-duplicate block(s)]`;
}

/* ---- JSON sampling ------------------------------------------------------- */

const ERRORISH = /\b(error|err|fail(ed|ure)?|exception|fatal|panic|critical|timeout|denied)\b/i;

function isErrorish(item: unknown): boolean {
  if (item === null || typeof item !== "object") {
    return typeof item === "string" && ERRORISH.test(item);
  }
  for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
    if (ERRORISH.test(k) && v !== null && v !== false && v !== "" && v !== 0) return true;
    if (typeof v === "string" && ERRORISH.test(v)) return true;
    if (/^(status|status_?code|code)$/i.test(k) && typeof v === "number" && v >= 400) return true;
  }
  return false;
}

/** Indices of items with a numeric field more than 3 standard deviations out. */
function outliers(items: unknown[]): Set<number> {
  const out = new Set<number>();
  const objs = items.filter((x) => x && typeof x === "object" && !Array.isArray(x)) as Record<
    string,
    unknown
  >[];
  if (objs.length < 10) return out;
  const keys = new Set<string>();
  for (const o of objs.slice(0, 50)) for (const k of Object.keys(o)) keys.add(k);
  for (const k of keys) {
    const vals = items.map((x) =>
      x && typeof x === "object" ? (x as Record<string, unknown>)[k] : undefined,
    );
    const nums = vals.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (nums.length < 10) continue;
    const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
    const sd = Math.sqrt(nums.reduce((a, b) => a + (b - mean) ** 2, 0) / nums.length);
    if (sd === 0) continue;
    vals.forEach((v, i) => {
      if (typeof v === "number" && Math.abs(v - mean) / sd > 3) out.add(i);
    });
  }
  return out;
}

function schemaOf(items: unknown[]): string {
  const first = items.find((x) => x && typeof x === "object" && !Array.isArray(x));
  if (!first) return typeof items[0];
  const keys = Object.keys(first as object);
  return `{${keys.slice(0, 12).join(",")}${keys.length > 12 ? ",…" : ""}}`;
}

function sampleValue(v: unknown, maxItems: number, depth: number): unknown {
  if (depth > 20) return v;
  if (Array.isArray(v)) {
    const items = v.map((x) => sampleValue(x, maxItems, depth + 1));
    if (items.length <= maxItems) return items;
    const keep = new Set<number>([0, 1, 2, items.length - 2, items.length - 1]);
    const errs: number[] = [];
    items.forEach((x, i) => {
      if (isErrorish(x)) errs.push(i);
    });
    for (const i of errs.slice(0, maxItems)) keep.add(i);
    for (const i of [...outliers(items)].slice(0, 5)) keep.add(i);
    const idx = [...keep].sort((a, b) => a - b);
    const out: unknown[] = [];
    let prev = -1;
    for (const i of idx) {
      if (i - prev > 1) {
        out.push(`… ${i - prev - 1} similar item(s) omitted, schema ${schemaOf(items)} …`);
      }
      out.push(items[i]);
      prev = i;
    }
    const kinds = [errs.length ? `${errs.length} error-like` : "", `${items.length} total`]
      .filter(Boolean)
      .join(", ");
    out.push(`[meshmind sampled ${idx.length} of ${items.length} items (${kinds})]`);
    return out;
  }
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = sampleValue(x, maxItems, depth + 1);
    return o;
  }
  return v;
}

/**
 * Shrink large arrays inside a standalone JSON payload. Non-JSON text comes
 * back unchanged. Arrays of at most `maxItems` items are left whole.
 */
export function sampleJson(text: string, maxItems = 20): string {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return text;
  }
  return JSON.stringify(sampleValue(parsed, maxItems, 0));
}

/* ---- query-aware chunk selection ---------------------------------------- */

export interface FocusOptions {
  /** Keep at most this many tokens of chunks (the elision markers are extra). */
  budgetTokens?: number;
  countTokens: (s: string) => number;
}

/**
 * Keep the chunks most relevant to `query`, in their original order.
 *
 * With a budget: greedy knapsack on relevance per token, then fill. Without:
 * keep every chunk scoring at least 20% of the best one. The first chunk
 * (usually imports, a title or a header) is kept when it fits, because the
 * rest often can't be read without it.
 */
export function focusOnQuery(text: string, query: string, opts: FocusOptions): string {
  const q = wordsOf(query);
  // Prose and code come in blank-line blocks; logs and dumps are one long run
  // of lines, where each line (in small groups) is the natural unit.
  let chunks = chunkText(text, 200);
  let sep = "\n\n";
  if (chunks.length < 4) {
    chunks = linesInGroups(text, 160);
    sep = "\n";
  }
  if (q.length === 0 || chunks.length < 2) return text;
  const scores = bm25(
    q,
    chunks.map((c) => wordsOf(c)),
  );
  const max = Math.max(...scores);
  if (max <= 0) return text; // nothing matches: don't guess
  const cost = chunks.map((c) => Math.max(1, opts.countTokens(c)));

  const keep = new Set<number>();
  if (opts.budgetTokens != null) {
    let room = opts.budgetTokens;
    if (cost[0] <= room * 0.15) {
      keep.add(0);
      room -= cost[0];
    }
    const order = scores
      .map((s, i) => i)
      .filter((i) => scores[i] > 0)
      .sort((a, b) => scores[b] / cost[b] - scores[a] / cost[a] || a - b);
    for (const i of order) {
      if (keep.has(i)) continue;
      if (cost[i] <= room) {
        keep.add(i);
        room -= cost[i];
      }
    }
    if (keep.size === 0) return text;
  } else {
    keep.add(0);
    scores.forEach((s, i) => {
      if (s >= max * 0.2) keep.add(i);
    });
  }

  const out: string[] = [];
  let gap = 0;
  chunks.forEach((c, i) => {
    if (keep.has(i)) {
      if (gap) out.push(`… [meshmind: ${gap} block(s) not relevant to the query] …`);
      gap = 0;
      out.push(c);
    } else gap++;
  });
  if (gap) out.push(`… [meshmind: ${gap} block(s) not relevant to the query] …`);
  return out.join(sep);
}

/** Consecutive lines merged until each group has at least `minChars`. */
function linesInGroups(text: string, minChars: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let len = 0;
  for (const line of text.split("\n")) {
    cur.push(line);
    len += line.length + 1;
    if (len >= minChars) {
      out.push(cur.join("\n"));
      cur = [];
      len = 0;
    }
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

/** Stable short hash, used for cache keys. */
export function shortHash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}
