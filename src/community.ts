/**
 * community.ts — Modularity-based community detection for the file graph.
 *
 * Louvain local moving (Blondel et al., 2008) with the refinement idea from
 * Leiden (Traag, Waltman & van Eck, 2019): after each round of moves, every
 * community is split into its connected parts before aggregation, so no
 * reported community is internally disconnected (a known Louvain defect).
 * This is not the full Leiden algorithm (its randomized refinement is left
 * out to keep output deterministic), but it gives the guarantee that matters
 * for a code map: each community is one connected subsystem.
 *
 * Deterministic: nodes are visited in sorted order and ties go to the lowest
 * community id, so the same graph always gives the same communities.
 */

export type WeightedGraph = Map<string, Map<string, number>>;

/** Undirected weighted graph from directed weighted edges (self-loops dropped). */
export function undirected(
  nodes: string[],
  edges: Iterable<[string, string, number]>,
): WeightedGraph {
  const g: WeightedGraph = new Map();
  for (const n of nodes) g.set(n, new Map());
  for (const [a, b, w] of edges) {
    if (a === b || !g.has(a) || !g.has(b)) continue;
    g.get(a)!.set(b, (g.get(a)!.get(b) ?? 0) + w);
    g.get(b)!.set(a, (g.get(b)!.get(a) ?? 0) + w);
  }
  return g;
}

/** Newman–Girvan modularity of a partition. */
export function modularity(g: WeightedGraph, part: Map<string, number>): number {
  let m2 = 0;
  const deg = new Map<string, number>();
  for (const [n, nb] of g) {
    let d = 0;
    for (const w of nb.values()) d += w;
    deg.set(n, d);
    m2 += d;
  }
  if (m2 === 0) return 0;
  let q = 0;
  const tot = new Map<number, number>();
  for (const [n, d] of deg) tot.set(part.get(n)!, (tot.get(part.get(n)!) ?? 0) + d);
  for (const [n, nb] of g) {
    for (const [v, w] of nb) if (part.get(n) === part.get(v)) q += w;
  }
  q /= m2;
  for (const t of tot.values()) q -= (t / m2) ** 2;
  return q;
}

/** One level: local moves, then split communities into connected parts. */
function level(g: WeightedGraph): Map<string, number> {
  const nodes = [...g.keys()].sort();
  const comm = new Map<string, number>();
  nodes.forEach((n, i) => comm.set(n, i));
  const deg = new Map<string, number>();
  let m2 = 0;
  for (const n of nodes) {
    let d = 0;
    for (const [v, w] of g.get(n)!) d += v === n ? 2 * w : w;
    deg.set(n, d);
    m2 += d;
  }
  if (m2 === 0) return comm;
  const tot = new Map<number, number>();
  for (const n of nodes) tot.set(comm.get(n)!, deg.get(n)!);

  for (let pass = 0; pass < 20; pass++) {
    let moved = false;
    for (const n of nodes) {
      const cur = comm.get(n)!;
      const kn = deg.get(n)!;
      const links = new Map<number, number>();
      for (const [v, w] of g.get(n)!) {
        if (v === n) continue;
        const c = comm.get(v)!;
        links.set(c, (links.get(c) ?? 0) + w);
      }
      tot.set(cur, tot.get(cur)! - kn);
      let best = cur;
      let bestGain = (links.get(cur) ?? 0) - (tot.get(cur)! * kn) / m2;
      for (const [c, w] of [...links.entries()].sort((a, b) => a[0] - b[0])) {
        const gain = w - (tot.get(c)! * kn) / m2;
        if (gain > bestGain + 1e-12) {
          bestGain = gain;
          best = c;
        }
      }
      tot.set(best, (tot.get(best) ?? 0) + kn);
      if (best !== cur) {
        comm.set(n, best);
        moved = true;
      }
    }
    if (!moved) break;
  }

  // Leiden's guarantee: split every community into connected components.
  const out = new Map<string, number>();
  let next = 0;
  for (const n of nodes) {
    if (out.has(n)) continue;
    const c = comm.get(n)!;
    const id = next++;
    const stack = [n];
    out.set(n, id);
    while (stack.length) {
      const x = stack.pop()!;
      for (const v of g.get(x)!.keys()) {
        if (!out.has(v) && comm.get(v) === c) {
          out.set(v, id);
          stack.push(v);
        }
      }
    }
  }
  return out;
}

/** Collapse each community into one node; edge weights are summed. */
function aggregate(g: WeightedGraph, part: Map<string, number>): WeightedGraph {
  const h: WeightedGraph = new Map();
  const key = (c: number) => `c${c}`;
  for (const c of new Set(part.values())) h.set(key(c), new Map());
  for (const [a, nb] of g) {
    const ca = key(part.get(a)!);
    for (const [b, w] of nb) {
      const cb = key(part.get(b)!);
      h.get(ca)!.set(cb, (h.get(ca)!.get(cb) ?? 0) + w);
    }
  }
  // Undirected input counted each edge from both ends; inter-community edges
  // stay symmetric, and self-loops carry 2× internal weight as degree expects.
  for (const [c, nb] of h) if (nb.has(c)) nb.set(c, nb.get(c)! / 2);
  return h;
}

/**
 * Communities of an undirected weighted graph, numbered 0..k-1 with the
 * largest first. Isolated nodes each form their own community.
 */
export function detectCommunities(g: WeightedGraph): Map<string, number> {
  let membership = new Map<string, string>(); // original node -> current super-node
  for (const n of g.keys()) membership.set(n, n);
  let cur = g;
  for (let round = 0; round < 10; round++) {
    const part = level(cur);
    const k = new Set(part.values()).size;
    const next = new Map<string, string>();
    for (const [orig, sup] of membership) next.set(orig, `c${part.get(sup)!}`);
    membership = next;
    if (k === cur.size) break; // nothing merged: done
    cur = aggregate(cur, part);
  }
  // Renumber: largest community first, ties by smallest member name.
  const groups = new Map<string, string[]>();
  for (const [n, c] of membership) {
    const list = groups.get(c);
    if (list) list.push(n);
    else groups.set(c, [n]);
  }
  const ordered = [...groups.values()]
    .map((m) => m.sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const out = new Map<string, number>();
  ordered.forEach((members, i) => members.forEach((n) => out.set(n, i)));
  return out;
}
