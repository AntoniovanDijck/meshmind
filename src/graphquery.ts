/**
 * graphquery.ts — The codebase graph as a workspace, not a dump.
 *
 * LocAgent (ACL 2025) showed agents localize code far better when they can
 * search and traverse a code graph with a few typed tools than when they get
 * the whole graph at once; graphify and GitNexus expose the same operations
 * over MCP. These are those operations over MeshMind's graph:
 *
 *   findSymbol    name → declarations, with signature, callers and callees
 *   neighbors     BFS from a file or symbol, by direction and relation
 *   impact        who depends on this, transitively, grouped by depth
 *   changeImpact  git diff → touched symbols → their impact
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import type { CodebaseMap, GraphEdge } from "./mapper.js";
import { outline, type OutlineEntry } from "./skeleton.js";
import type { ChangedFile } from "./history.js";

type Relation = GraphEdge["relation"];

export interface SymbolHit {
  id: string; // file::name
  file: string;
  name: string;
  line?: number;
  signature?: string;
  callers: string[]; // files that call it
  calls: string[]; // project symbols its file calls (file-level resolution)
}

const fileOf = (id: string) => id.split("::")[0];

async function outlineFor(map: CodebaseMap, file: string): Promise<OutlineEntry[]> {
  const ext = path.extname(file).toLowerCase();
  try {
    return outline(await fs.readFile(path.join(map.root, file), "utf8"), ext);
  } catch {
    return [];
  }
}

/** Declarations whose name matches `query` (exact first, then case-insensitive substring). */
export async function findSymbol(
  map: CodebaseMap,
  query: string,
  limit = 20,
): Promise<SymbolHit[]> {
  const q = query.toLowerCase();
  const syms = map.nodes.filter((n) => n.kind === "symbol");
  const exact = syms.filter((n) => n.label === query);
  const loose = syms.filter((n) => n.label !== query && n.label.toLowerCase().includes(q));
  const chosen = [...exact, ...loose].slice(0, limit);
  const out: SymbolHit[] = [];
  const outlines = new Map<string, OutlineEntry[]>();
  for (const n of chosen) {
    if (!outlines.has(n.file)) outlines.set(n.file, await outlineFor(map, n.file));
    const o = outlines
      .get(n.file)!
      .find((e) => e.name === n.label || e.name.endsWith(`.${n.label}`));
    const callers = map.edges
      .filter((e) => e.relation === "calls" && e.target === n.id)
      .map((e) => e.source);
    const calls = map.edges
      .filter((e) => e.relation === "calls" && e.source === n.file)
      .map((e) => e.target);
    out.push({
      id: n.id,
      file: n.file,
      name: n.label,
      line: o?.line,
      signature: o?.signature,
      callers: [...new Set(callers)].sort(),
      calls: [...new Set(calls)].sort().slice(0, 30),
    });
  }
  return out;
}

/** Resolve a user-given target (file path, file::symbol, or bare symbol name) to graph ids. */
export function resolveTarget(map: CodebaseMap, target: string): string[] {
  const t = target.replace(/^\.\//, "");
  if (map.nodes.some((n) => n.id === t)) return [t];
  const byName = map.nodes.filter((n) => n.kind === "symbol" && n.label === t).map((n) => n.id);
  if (byName.length) return byName;
  const bySuffix = map.nodes.filter(
    (n) => n.kind === "file" && (n.id.endsWith(`/${t}`) || n.id === t),
  );
  return bySuffix.map((n) => n.id);
}

export interface NeighborStep {
  depth: number;
  from: string;
  to: string;
  relation: Relation;
  direction: "out" | "in";
  confidence: GraphEdge["confidence"];
}

/**
 * Typed BFS. A symbol node's outgoing edges are its file's (calls are resolved
 * per file), so starting at a symbol explores its file's dependencies too.
 */
export function neighbors(
  map: CodebaseMap,
  start: string[],
  opts: { direction?: "out" | "in" | "both"; hops?: number; relations?: Relation[] } = {},
): NeighborStep[] {
  const dir = opts.direction ?? "both";
  const hops = Math.min(Math.max(opts.hops ?? 1, 1), 4);
  const rel = new Set<Relation>(opts.relations ?? ["imports", "calls"]);
  const outIdx = new Map<string, GraphEdge[]>();
  const inIdx = new Map<string, GraphEdge[]>();
  for (const e of map.edges) {
    if (!rel.has(e.relation)) continue;
    (outIdx.get(e.source) ?? outIdx.set(e.source, []).get(e.source)!).push(e);
    (inIdx.get(e.target) ?? inIdx.set(e.target, []).get(e.target)!).push(e);
    // calls target a symbol; let a file be reached "in" through its symbols too
    const tf = fileOf(e.target);
    if (tf !== e.target) (inIdx.get(tf) ?? inIdx.set(tf, []).get(tf)!).push(e);
  }
  const seen = new Set(start);
  let frontier = [...start];
  const steps: NeighborStep[] = [];
  for (let d = 1; d <= hops && frontier.length; d++) {
    const next: string[] = [];
    for (const node of frontier) {
      const keys = [node, fileOf(node)];
      if (dir !== "in") {
        for (const k of new Set(keys))
          for (const e of outIdx.get(k) ?? []) {
            steps.push({
              depth: d,
              from: node,
              to: e.target,
              relation: e.relation,
              direction: "out",
              confidence: e.confidence,
            });
            if (!seen.has(e.target)) {
              seen.add(e.target);
              next.push(e.target);
            }
          }
      }
      if (dir !== "out") {
        for (const e of inIdx.get(node) ?? []) {
          steps.push({
            depth: d,
            from: node,
            to: e.source,
            relation: e.relation,
            direction: "in",
            confidence: e.confidence,
          });
          if (!seen.has(e.source)) {
            seen.add(e.source);
            next.push(e.source);
          }
        }
      }
    }
    frontier = next;
  }
  // Same edge reached from two frontier nodes: keep the first.
  const uniq = new Map<string, NeighborStep>();
  for (const s of steps) {
    const k = `${s.from}|${s.to}|${s.relation}|${s.direction}`;
    if (!uniq.has(k)) uniq.set(k, s);
  }
  return [...uniq.values()];
}

export interface ImpactLevel {
  depth: number;
  files: { file: string; via: Relation; confidence: GraphEdge["confidence"] }[];
}

/**
 * Blast radius: files that import or call the targets, then their dependents,
 * up to `depth`. Co-change partners from git history are listed separately
 * because they are evidence of coupling, not a dependency.
 */
export function impact(
  map: CodebaseMap,
  targets: string[],
  depth = 3,
): {
  levels: ImpactLevel[];
  coChanged: { file: string; together: number; strength: number }[];
} {
  const max = Math.min(Math.max(depth, 1), 5);
  const reached = new Map<string, number>();
  const targetFiles = new Set(targets.map(fileOf));
  for (const f of targetFiles) reached.set(f, 0);
  const levels: ImpactLevel[] = [];
  // Depth 1 for a symbol target: only callers of that symbol (and importers of its file).
  let frontier = targets;
  for (let d = 1; d <= max && frontier.length; d++) {
    const level: ImpactLevel = { depth: d, files: [] };
    const next: string[] = [];
    for (const t of frontier) {
      const isSymbol = t.includes("::");
      for (const e of map.edges) {
        const hitsCall =
          e.relation === "calls" && (isSymbol ? e.target === t : fileOf(e.target) === t);
        const hitsImport = e.relation === "imports" && e.target === fileOf(t);
        if (!hitsCall && !hitsImport) continue;
        if (reached.has(e.source)) continue;
        reached.set(e.source, d);
        level.files.push({ file: e.source, via: e.relation, confidence: e.confidence });
        next.push(e.source);
      }
    }
    if (level.files.length) {
      level.files.sort((a, b) => a.file.localeCompare(b.file));
      levels.push(level);
    }
    frontier = next;
  }
  const coChanged = (map.analysis.coChange ?? [])
    .filter((c) => targetFiles.has(c.a) || targetFiles.has(c.b))
    .map((c) => ({
      file: targetFiles.has(c.a) ? c.b : c.a,
      together: c.together,
      strength: c.strength,
    }))
    .filter((c) => !targetFiles.has(c.file));
  return { levels, coChanged };
}

export interface ChangeImpact {
  changed: { file: string; status: ChangedFile["status"]; symbols: string[] }[];
  impact: ReturnType<typeof impact>;
}

/** Map changed line ranges to the declarations they fall in, then take their impact. */
export async function changeImpact(
  map: CodebaseMap,
  changes: ChangedFile[],
  depth = 2,
): Promise<ChangeImpact> {
  const known = new Set(map.files.map((f) => f.path.split(path.sep).join("/")));
  const changed: ChangeImpact["changed"] = [];
  const targets: string[] = [];
  for (const c of changes) {
    if (!known.has(c.file) && c.status !== "deleted") continue;
    const entries = (await outlineFor(map, c.file))
      .filter((e) => e.kind !== "method")
      .sort((a, b) => a.line - b.line);
    const symbols = new Set<string>();
    if (c.ranges.length && entries.length) {
      entries.forEach((e, i) => {
        const end = i + 1 < entries.length ? entries[i + 1].line - 1 : Infinity;
        if (c.ranges.some(([s, t]) => s <= end && t >= e.line)) symbols.add(e.name);
      });
    }
    changed.push({ file: c.file, status: c.status, symbols: [...symbols] });
    if (symbols.size) for (const s of symbols) targets.push(`${c.file}::${s}`);
    else targets.push(c.file);
  }
  return { changed, impact: impact(map, targets, depth) };
}
