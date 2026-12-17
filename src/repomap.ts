/**
 * repomap.ts — A ranked map of a repository that fits a token budget.
 *
 * The idea comes from Aider's repo map: rank files with PageRank over the
 * "who references whom" graph, hand each file's rank to the symbols other
 * files actually use, and print the best signatures until the budget is
 * spent. With `focus` files the teleport vector is concentrated on them
 * (personalized PageRank), so the map centres on what the agent is editing.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import type { CodebaseMap } from "./mapper.js";
import { outline, type OutlineEntry } from "./skeleton.js";

export interface RepoMapOptions {
  targetTokens: number;
  /** Repo-relative (posix) paths to personalize the ranking towards. */
  focus?: string[];
  countTokens: (s: string) => number;
}

export interface RankedSymbol {
  file: string;
  name: string;
  score: number;
  line?: number;
  signature: string;
}

export interface RepoMapResult {
  text: string;
  tokens: number;
  files: { file: string; rank: number }[];
  symbols: RankedSymbol[];
  shownSymbols: number;
  totalSymbols: number;
}

/**
 * PageRank with an optional personalization vector. `edges` maps source to
 * weighted targets. Dangling mass is redistributed by the teleport vector.
 */
export function pagerank(
  nodes: string[],
  edges: Map<string, Map<string, number>>,
  personalize: Set<string> = new Set(),
  damping = 0.85,
  iterations = 50,
): Map<string, number> {
  const n = nodes.length;
  const rank = new Map<string, number>();
  if (n === 0) return rank;
  const focus = nodes.filter((x) => personalize.has(x));
  const tele = new Map<string, number>();
  for (const x of nodes) {
    tele.set(x, focus.length ? (personalize.has(x) ? 1 / focus.length : 0) : 1 / n);
    rank.set(x, 1 / n);
  }
  const outW = new Map<string, number>();
  for (const [src, ts] of edges) {
    let w = 0;
    for (const v of ts.values()) w += v;
    outW.set(src, w);
  }
  for (let it = 0; it < iterations; it++) {
    const next = new Map<string, number>();
    let dangling = 0;
    for (const x of nodes) {
      next.set(x, 0);
      if (!(outW.get(x) ?? 0)) dangling += rank.get(x)!;
    }
    for (const [src, ts] of edges) {
      const total = outW.get(src) ?? 0;
      if (!total) continue;
      const r = rank.get(src) ?? 0;
      for (const [dst, w] of ts) {
        if (next.has(dst)) next.set(dst, next.get(dst)! + (damping * r * w) / total);
      }
    }
    let delta = 0;
    for (const x of nodes) {
      const v = next.get(x)! + damping * dangling * tele.get(x)! + (1 - damping) * tele.get(x)!;
      delta += Math.abs(v - rank.get(x)!);
      rank.set(x, v);
    }
    if (delta < 1e-9) break;
  }
  return rank;
}

/** Build the ranked, budgeted map from a finished scan. */
export async function buildRepoMap(map: CodebaseMap, opts: RepoMapOptions): Promise<RepoMapResult> {
  const files = map.files.map((f) => f.path.split(path.sep).join("/"));
  const fileSet = new Set(files);

  // Weighted reference graph: calls count per (caller file, callee file), plus
  // one per import. Self-references don't count.
  const edges = new Map<string, Map<string, number>>();
  const add = (a: string, b: string, w: number) => {
    if (a === b || !fileSet.has(a) || !fileSet.has(b)) return;
    const m = edges.get(a) ?? new Map<string, number>();
    m.set(b, (m.get(b) ?? 0) + w);
    edges.set(a, m);
  };
  // Who references each symbol, for handing rank to definitions.
  const refs = new Map<string, Map<string, number>>(); // symbolId -> caller -> count
  for (const e of map.edges) {
    if (e.relation === "imports") add(e.source, e.target, 1);
    if (e.relation === "calls") {
      const file = e.target.split("::")[0];
      add(e.source, file, e.confidence === "AMBIGUOUS" ? 0.25 : 1);
      const m = refs.get(e.target) ?? new Map<string, number>();
      m.set(e.source, (m.get(e.source) ?? 0) + 1);
      refs.set(e.target, m);
    }
  }

  const focus = new Set((opts.focus ?? []).map((f) => f.replace(/^\.\//, "")));
  const rank = pagerank(files, edges, focus);

  // Outlines (signatures) for files we can parse; plain names elsewhere.
  const outlines = new Map<string, OutlineEntry[]>();
  await Promise.all(
    map.files.map(async (f) => {
      const rel = f.path.split(path.sep).join("/");
      try {
        const text = await fs.readFile(path.join(map.root, f.path), "utf8");
        const o = outline(text, f.ext);
        if (o.length) outlines.set(rel, o);
      } catch {
        /* unreadable now: fall back to names */
      }
    }),
  );

  const symbols: RankedSymbol[] = [];
  for (const f of map.files) {
    const rel = f.path.split(path.sep).join("/");
    const r = rank.get(rel) ?? 0;
    const entries: { name: string; line?: number; signature: string; key: string }[] =
      outlines.get(rel)?.map((o) => ({
        name: o.name,
        line: o.line,
        signature: o.signature,
        key: o.name.split(".")[0],
      })) ?? f.symbols.map((s) => ({ name: s, signature: s, key: s }));
    for (const e of entries) {
      const callers = refs.get(`${rel}::${e.key}`);
      let score = r * 0.05; // defined in an important file
      if (callers) {
        for (const [caller, count] of callers) {
          const outTotal = [...(edges.get(caller)?.values() ?? [])].reduce((a, b) => a + b, 0) || 1;
          score += ((rank.get(caller) ?? 0) * Math.min(count, 5)) / outTotal;
        }
      }
      if (focus.has(rel)) score += r; // the agent is working here
      if (e.name.includes(".")) score *= 0.8; // methods follow their class
      symbols.push({ file: rel, name: e.name, line: e.line, signature: e.signature, score });
    }
  }
  symbols.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  const render = (chosen: RankedSymbol[]): string => {
    const byFile = new Map<string, RankedSymbol[]>();
    for (const s of chosen) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
    const order = [...byFile.keys()].sort(
      (a, b) => (rank.get(b) ?? 0) - (rank.get(a) ?? 0) || a.localeCompare(b),
    );
    const lines: string[] = [];
    for (const f of order) {
      lines.push(`${f}:`);
      const ss = byFile.get(f)!.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
      for (const s of ss) lines.push(`│ ${s.signature}`);
    }
    return lines.join("\n");
  };

  // Greedy fill; estimate cost per symbol, verify with an exact count, trim.
  const chosen: RankedSymbol[] = [];
  const seenFiles = new Set<string>();
  let used = 0;
  for (const s of symbols) {
    const cost =
      opts.countTokens(`│ ${s.signature}\n`) +
      (seenFiles.has(s.file) ? 0 : opts.countTokens(`${s.file}:\n`));
    if (used + cost > opts.targetTokens) continue;
    chosen.push(s);
    seenFiles.add(s.file);
    used += cost;
  }
  let text = render(chosen);
  let tokens = opts.countTokens(text);
  while (tokens > opts.targetTokens && chosen.length) {
    chosen.pop();
    text = render(chosen);
    tokens = opts.countTokens(text);
  }

  return {
    text,
    tokens,
    files: files.map((f) => ({ file: f, rank: rank.get(f) ?? 0 })).sort((a, b) => b.rank - a.rank),
    symbols,
    shownSymbols: chosen.length,
    totalSymbols: symbols.length,
  };
}
