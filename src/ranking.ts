/**
 * ranking.ts — Retrieval-literature ranking primitives, dependency-free.
 *
 *   - BM25 (Robertson & Zaragoza, 2009) for topic relevance: rare query words
 *     count for more than common ones, long texts don't win by length alone.
 *   - Reciprocal Rank Fusion (Cormack, Clarke & Büttcher, SIGIR 2009) to merge
 *     signals whose raw scales are incomparable: an HN score, a GitHub star
 *     count and a Reddit upvote total can't be added, but their ranks can.
 *   - Maximal Marginal Relevance (Carbonell & Goldstein, SIGIR 1998) so the
 *     top of the list isn't eight copies of the same story.
 *   - Union-find clustering on pairwise Jaccard, which (unlike a greedy,
 *     growing-keyword pass) doesn't depend on input order.
 *
 * Everything here is pure and deterministic, so it is unit-tested offline.
 */

export const RRF_K = 60;

/** Jaccard similarity of two token sets (0..1). */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (large.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * BM25 score of each document against the query, using the documents
 * themselves as the corpus for IDF. Returns raw scores (not normalized).
 */
export function bm25(query: string[], docs: string[][], k1 = 1.2, b = 0.75): number[] {
  const N = docs.length;
  if (N === 0 || query.length === 0) return docs.map(() => 0);
  const avgdl = docs.reduce((a, d) => a + d.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const q = [...new Set(query)];
  return docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      s += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + (b * d.length) / avgdl));
    }
    return s;
  });
}

/**
 * Ranks (0 = best) of `values` sorted descending; ties share the better rank
 * so equal evidence never ranks differently by accident of input order.
 */
export function ranksDesc(values: number[]): number[] {
  const order = values.map((v, i) => [v, i] as const).sort((x, y) => y[0] - x[0]);
  const ranks = new Array<number>(values.length);
  let prevValue = NaN;
  let prevRank = 0;
  order.forEach(([v, i], pos) => {
    const r = v === prevValue ? prevRank : pos;
    ranks[i] = r;
    prevValue = v;
    prevRank = r;
  });
  return ranks;
}

/**
 * Within-group percentile (1 = best of its group, 0 = worst). Used to make
 * engagement comparable across sources before ranking it globally.
 */
export function percentileWithin(values: number[], groups: string[]): number[] {
  const byGroup = new Map<string, number[]>();
  groups.forEach((g, i) => {
    const list = byGroup.get(g);
    if (list) list.push(i);
    else byGroup.set(g, [i]);
  });
  const out = new Array<number>(values.length).fill(0);
  for (const idx of byGroup.values()) {
    if (idx.length === 1) {
      out[idx[0]] = 0.5; // a lone item says nothing about its standing
      continue;
    }
    const r = ranksDesc(idx.map((i) => values[i]));
    idx.forEach((i, k) => (out[i] = 1 - r[k] / (idx.length - 1)));
  }
  return out;
}

/** One ranked signal for RRF: higher `values` are better. */
export interface Signal {
  values: number[];
  weight: number;
}

/** Weighted Reciprocal Rank Fusion: Σ w / (k + rank + 1). */
export function rrf(signals: Signal[], k = RRF_K): number[] {
  const n = signals[0]?.values.length ?? 0;
  const out = new Array<number>(n).fill(0);
  for (const s of signals) {
    const r = ranksDesc(s.values);
    for (let i = 0; i < n; i++) out[i] += s.weight / (k + r[i] + 1);
  }
  return out;
}

/**
 * Maximal Marginal Relevance ordering. `scores` are relevance (any scale),
 * `sim(i, j)` is similarity in 0..1. Returns indices, best first. O(n²).
 */
export function mmrOrder(
  scores: number[],
  sim: (i: number, j: number) => number,
  lambda = 0.75,
): number[] {
  const n = scores.length;
  if (n === 0) return [];
  const max = Math.max(...scores);
  const min = Math.min(...scores);
  const norm = scores.map((s) => (max > min ? (s - min) / (max - min) : 1));
  const maxSim = new Array<number>(n).fill(0);
  const picked: number[] = [];
  const left = new Set(scores.map((_, i) => i));
  while (left.size) {
    let best = -1;
    let bestVal = -Infinity;
    for (const i of left) {
      const v = lambda * norm[i] - (1 - lambda) * maxSim[i];
      if (v > bestVal || (v === bestVal && i < best)) {
        bestVal = v;
        best = i;
      }
    }
    picked.push(best);
    left.delete(best);
    for (const i of left) maxSim[i] = Math.max(maxSim[i], sim(i, best));
  }
  return picked;
}

/** Union-find clusters of items whose pairwise similarity meets `threshold`. */
export function clusterBySimilarity(
  n: number,
  sim: (i: number, j: number) => number,
  threshold: number,
): number[][] {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (sim(i, j) >= threshold) {
        const a = find(i);
        const b = find(j);
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = groups.get(r);
    if (list) list.push(i);
    else groups.set(r, [i]);
  }
  return [...groups.values()];
}
