/**
 * history.ts — What git history says about a codebase that imports can't.
 *
 *   - co-change coupling (Zimmermann et al., ICSE 2004; Gall et al., 1998):
 *     files that keep changing in the same commits belong together, even
 *     when no import connects them (config + code, tests + code, two
 *     services sharing a wire format).
 *   - hotspots (Tornhill, "Your Code as a Crime Scene"): files that change
 *     often *and* are large are where bugs and effort concentrate.
 *
 * Read-only: runs `git log` / `git diff` with a fixed argument list (no shell),
 * a timeout and an output cap. Returns null when the directory is not in a git
 * repository or git is unavailable.
 */

import { execFile } from "node:child_process";
import path from "node:path";

const MAX_COMMITS = 500;
const MAX_FILES_PER_COMMIT = 30; // bulk renames/formatting say nothing about coupling
const TIMEOUT_MS = 15_000;
const MAX_BUFFER = 16 * 1024 * 1024;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

export interface CoChange {
  a: string;
  b: string;
  together: number; // commits touching both
  /** together ÷ changes of the less-changed file (0..1). */
  strength: number;
}

export interface Hotspot {
  file: string;
  commits: number;
  lines: number;
  score: number; // commits × lines, normalized to the top file = 1
}

export interface History {
  commitsScanned: number;
  changes: Map<string, number>; // scan-root-relative path -> commits touching it
  coChange: CoChange[];
}

/** Path of `root` relative to the repository top level ("" at the top). */
async function prefixOf(root: string): Promise<string | null> {
  const out = await git(root, ["rev-parse", "--show-prefix"]);
  return out === null ? null : out.trim();
}

/**
 * Mine the last MAX_COMMITS non-merge commits. Only files under `root`, and
 * in `known` when given, are counted. Paths come back relative to `root`.
 */
export async function mineHistory(root: string, known?: Set<string>): Promise<History | null> {
  const prefix = await prefixOf(root);
  if (prefix === null) return null;
  const out = await git(root, [
    "log",
    "--no-merges",
    "--no-renames",
    `-n${MAX_COMMITS}`,
    "--format=--%H",
    "--name-only",
    "--",
    ".",
  ]);
  if (out === null) return null;

  const changes = new Map<string, number>();
  const pairs = new Map<string, number>();
  let commits = 0;
  const flush = (files: string[]) => {
    if (!files.length) return;
    commits++;
    const fs = [...new Set(files)].sort();
    for (const f of fs) changes.set(f, (changes.get(f) ?? 0) + 1);
    if (fs.length > MAX_FILES_PER_COMMIT) return;
    for (let i = 0; i < fs.length; i++)
      for (let j = i + 1; j < fs.length; j++) {
        const k = `${fs[i]}\u0000${fs[j]}`;
        pairs.set(k, (pairs.get(k) ?? 0) + 1);
      }
  };
  let cur: string[] = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("--")) {
      flush(cur);
      cur = [];
      continue;
    }
    const t = line.trim();
    if (!t || !t.startsWith(prefix)) continue;
    const rel = t.slice(prefix.length);
    if (known && !known.has(rel)) continue;
    cur.push(rel);
  }
  flush(cur);

  const coChange: CoChange[] = [];
  for (const [k, together] of pairs) {
    if (together < 3) continue;
    const [a, b] = k.split("\u0000");
    const strength = together / Math.min(changes.get(a)!, changes.get(b)!);
    if (strength < 0.5) continue;
    coChange.push({ a, b, together, strength: Math.round(strength * 100) / 100 });
  }
  coChange.sort(
    (x, y) => y.together * y.strength - x.together * x.strength || x.a.localeCompare(y.a),
  );
  return { commitsScanned: commits, changes, coChange: coChange.slice(0, 50) };
}

export function hotspots(h: History, lines: Map<string, number>, top = 10): Hotspot[] {
  const raw = [...h.changes.entries()]
    .filter(([f]) => lines.has(f))
    .map(([file, commits]) => ({
      file,
      commits,
      lines: lines.get(file)!,
      score: commits * lines.get(file)!,
    }));
  const max = Math.max(1, ...raw.map((r) => r.score));
  return raw
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, top)
    .map((r) => ({ ...r, score: Math.round((r.score / max) * 100) / 100 }));
}

export interface ChangedFile {
  file: string; // scan-root-relative
  /** Changed line ranges in the new version, 1-based inclusive. Empty = whole file / deleted. */
  ranges: [number, number][];
  status: "modified" | "added" | "deleted";
}

/**
 * Files and line ranges changed against `base` (default HEAD: the working
 * tree's uncommitted changes, staged or not). `base` must look like a ref.
 */
export async function changedFiles(root: string, base = "HEAD"): Promise<ChangedFile[] | null> {
  if (!/^[\w./~^@{}-]{1,100}$/.test(base) || base.startsWith("-")) return null;
  const prefix = await prefixOf(root);
  if (prefix === null) return null;
  const out = await git(root, [
    "diff",
    "--no-color",
    "--unified=0",
    "--no-renames",
    base,
    "--",
    ".",
  ]);
  if (out === null) return null;
  const files: ChangedFile[] = [];
  let cur: ChangedFile | null = null;
  let added = false;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = null;
      added = false;
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p === "/dev/null") {
        if (cur) cur.status = "deleted";
        continue;
      }
      const rel = p.replace(/^b\//, "");
      if (!rel.startsWith(prefix)) continue;
      cur = { file: rel.slice(prefix.length), ranges: [], status: added ? "added" : "modified" };
      files.push(cur);
    } else if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      if (p !== "/dev/null") {
        const rel = p.replace(/^a\//, "");
        if (rel.startsWith(prefix)) {
          cur = { file: rel.slice(prefix.length), ranges: [], status: "modified" };
          files.push(cur);
        }
      } else {
        cur = null; // added file: the "+++" line creates it
        added = true;
      }
    } else if (line.startsWith("@@") && cur) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const len = m[2] === undefined ? 1 : Number(m[2]);
        if (len > 0) cur.ranges.push([start, start + len - 1]);
      }
    }
  }
  // "---" then "+++" for the same modified file pushed it twice; merge.
  const merged = new Map<string, ChangedFile>();
  for (const f of files) {
    const prev = merged.get(f.file);
    if (prev) {
      prev.ranges.push(...f.ranges);
      if (f.status === "deleted") prev.status = "deleted";
    } else merged.set(f.file, f);
  }
  // Untracked new files are invisible to `git diff`; list them too.
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "--", "."]);
  for (const line of (untracked ?? "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const rel = path.posix.normalize(t);
    if (!merged.has(rel)) merged.set(rel, { file: rel, ranges: [], status: "added" });
  }
  return [...merged.values()];
}
