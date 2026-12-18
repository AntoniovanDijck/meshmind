/**
 * benchmark.ts — Real, reproducible compression benchmarks.
 *
 * Generates representative payloads (verbose logs, JSON, HTML, source code, a
 * RAG-style concatenation), then reports exact BPE tokens before/after, percent
 * saved, and wall-clock time. Also exercises budget mode: given a target, did
 * crushToBudget actually land under it, and how fast?
 *
 * Run: `npm run benchmark`. Output is deterministic (fixed fixtures) except for
 * timings. Uses a temp MESHMIND_HOME so it never touches the real store.
 */

import os from "node:os";
import path from "node:path";
import { rmSync } from "node:fs";
import type { CrushOptions } from "./crusher.js";

process.env.MESHMIND_HOME = path.join(os.tmpdir(), `mm-bench-home-${process.pid}`);

const { crush, crushToBudget, countTokens } = await import("./crusher.js");

/* ---- fixtures ----------------------------------------------------------- */
function verboseLog(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    if (i % 5 === 0) lines.push("ERROR  connection refused (ECONNREFUSED) — retrying in 200ms");
    else if (i % 5 === 1)
      lines.push("ERROR  connection refused (ECONNREFUSED) — retrying in 200ms");
    else
      lines.push(
        `INFO   ${new Date(1700000000000 + i * 1000).toISOString()} request ${i} handled in ${10 + (i % 40)}ms by worker-${i % 8}`,
      );
  }
  return lines.join("\n");
}

function bigJson(n: number): string {
  const arr = Array.from({ length: n }, (_, i) => ({
    id: i,
    name: `item-${i}`,
    active: i % 2 === 0,
    tags: ["alpha", "beta", "gamma"].slice(0, (i % 3) + 1),
    meta: { created: "2026-06-16T00:00:00Z", score: (i * 7) % 100 },
  }));
  return JSON.stringify(arr, null, 2);
}

function htmlPage(n: number): string {
  const items = Array.from(
    { length: n },
    (_, i) =>
      `<li class="row" data-id="${i}"><a href="/x/${i}">Item ${i}</a><span class="muted">detail ${i}</span></li>`,
  ).join("\n");
  return `<!doctype html><html><head><style>.row{display:flex}.muted{color:#999}</style>
<script>window.__DATA__=${JSON.stringify({ n })};track();</script></head>
<body><nav>Home · About · Contact</nav><main><h1>Listing</h1><ul>
${items}
</ul></main><footer>© 2026 Example Inc. All rights reserved.</footer></body></html>`;
}

function ragConcat(n: number): string {
  const para =
    "The Model Context Protocol is an open standard that lets AI agents connect to tools and data sources. " +
    "It is transport-agnostic and works over stdio or HTTP. Servers expose tools, resources, and prompts. ";
  // simulate retrieved chunks with heavy overlap (the realistic RAG case)
  return Array.from({ length: n }, (_, i) => `[chunk ${i}]\n${para}${para}`).join("\n\n");
}

/* ---- harness ------------------------------------------------------------ */
interface Row {
  name: string;
  origTok: number;
  crushedTok: number;
  pct: number;
  ms: number;
}

function bench(name: string, input: string, opts: CrushOptions = {}): Row {
  const origTok = countTokens(input);
  const t0 = performance.now();
  const r = crush(input, { reversible: false, ...opts });
  const ms = performance.now() - t0;
  return { name, origTok, crushedTok: r.crushedTokens, pct: r.savedPercent, ms };
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function printTable(rows: Row[]): void {
  const head = ["fixture", "orig tok", "crushed", "saved", "ms"];
  const data = rows.map((r) => [
    r.name,
    fmt(r.origTok),
    fmt(r.crushedTok),
    `${r.pct}%`,
    r.ms.toFixed(1),
  ]);
  const widths = head.map((h, c) => Math.max(h.length, ...data.map((d) => d[c].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(head));
  console.log(widths.map((w) => "─".repeat(w)).join("  "));
  for (const d of data) console.log(line(d));
}

async function main() {
  console.log("\n=== MeshMind compression benchmark ===\n");
  console.log(`node ${process.version} · ${os.platform()}/${os.arch()}\n`);

  const rows: Row[] = [
    bench("verbose log (2k lines)", verboseLog(2000)),
    bench("JSON array (2k objects)", bigJson(2000)),
    bench("HTML listing (1k rows)", htmlPage(1000)),
    bench("RAG concat (200 chunks)", ragConcat(200)),
    bench("RAG concat + near-dedup", ragConcat(200), {
      algorithms: ["strip", "whitespace", "line-dedup", "json-min", "near-dedup"],
    }),
    bench("JSON array + json-sample", bigJson(2000), { algorithms: ["json-min", "json-sample"] }),
    bench("source code (this repo)", await readSelf()),
    bench("source code + skeleton", await readSelf(), {
      mode: "code",
      language: ".ts",
      algorithms: ["strip", "whitespace", "line-dedup", "json-min", "skeleton"],
    }),
  ];
  printTable(rows);

  const totalOrig = rows.reduce((a, r) => a + r.origTok, 0);
  const totalCrush = rows.reduce((a, r) => a + r.crushedTok, 0);
  const totalPct = Math.round(((totalOrig - totalCrush) / totalOrig) * 1000) / 10;
  console.log(
    `\nTOTAL: ${fmt(totalOrig)} → ${fmt(totalCrush)} tokens  (-${totalPct}%, ${fmt(totalOrig - totalCrush)} saved)\n`,
  );

  // --- budget mode accuracy ---
  console.log("=== Budget mode (crushToBudget) ===\n");
  const log = verboseLog(2000);
  const budgets = [2000, 1000, 400, 150];
  console.log("input: verbose log (2k lines), orig", fmt(countTokens(log)), "tok\n");
  console.log("target   result   hit   ms    stages");
  console.log("──────   ──────   ───   ────  ──────");
  for (const target of budgets) {
    const t0 = performance.now();
    const b = crushToBudget(log, target);
    const ms = performance.now() - t0;
    console.log(
      `${String(target).padStart(6)}   ${String(b.crushedTokens).padStart(6)}   ` +
        `${b.hitBudget ? " ✓ " : " ✗ "}   ${ms.toFixed(0).padStart(4)}  ${b.escalation.length}`,
    );
  }
  console.log("");

  await factRetention();

  try {
    rmSync(process.env.MESHMIND_HOME!, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

/* ---- quality: fact retention ------------------------------------------- */
/**
 * Savings mean nothing if the facts are gone. Each fixture plants "needles"
 * (facts a reader would need) and we count how many survive compression.
 * This is a cheap, model-free proxy for the task-success evaluations used in
 * the compression literature (e.g. ACON): a fact that is gone can't be used.
 */
interface RetentionCase {
  name: string;
  input: string;
  needles: string[];
  runs: { label: string; run: (input: string) => string }[];
}

function needleLog(): { input: string; needles: string[] } {
  const lines = verboseLog(2000).split("\n");
  const needles = [
    "FATAL disk /dev/sda1 full (100%) on db-primary",
    "user 48213 locked after 5 failed logins",
    "migration 0042_add_index failed: duplicate key",
  ];
  lines.splice(400, 0, `ERROR  ${needles[0]}`);
  lines.splice(1100, 0, `WARN   ${needles[1]}`);
  lines.splice(1700, 0, `ERROR  ${needles[2]}`);
  return { input: lines.join("\n"), needles };
}

function needleJson(): { input: string; needles: string[] } {
  const arr = Array.from({ length: 2000 }, (_, i) => ({
    id: i,
    route: `/api/v1/items/${i}`,
    status: i === 1337 ? 503 : 200,
    latencyMs: i === 1500 ? 98_000 : 20 + (i % 15),
    error: i === 642 ? "upstream timeout talking to billing" : null,
  }));
  return {
    input: JSON.stringify(arr, null, 2),
    needles: ['"id":1337', '"id":1500', "upstream timeout talking to billing"],
  };
}

function needleRag(): { input: string; needles: string[] } {
  const base = ragConcat(200).split("\n\n");
  const needles = [
    "The 2026-07-28 revision deprecates Sampling, Roots and Logging.",
    "Servers SHOULD return tools in a deterministic order.",
  ];
  base.splice(57, 0, `[chunk x]\n${needles[0]}`);
  base.splice(143, 0, `[chunk y]\n${needles[1]}`);
  return { input: base.join("\n\n"), needles };
}

async function factRetention(): Promise<void> {
  console.log("=== Fact retention (needles that survive compression) ===\n");
  const code = await readSelf();
  const codeNeedles = [...code.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);
  const log = needleLog();
  const json = needleJson();
  const rag = needleRag();
  const budget =
    (t: number, extra: object = {}) =>
    (input: string) =>
      crushToBudget(input, t, { reversible: false, ...extra }).text;

  const cases: RetentionCase[] = [
    {
      name: "log + 3 incidents",
      ...log,
      runs: [
        { label: "default", run: (i) => crush(i, { reversible: false }).text },
        { label: "budget 400", run: budget(400) },
        {
          label: "budget 400 + query",
          run: budget(400, { query: "disk full locked failed migration" }),
        },
      ],
    },
    {
      name: "JSON 2k rows + 3 anomalies",
      ...json,
      runs: [
        { label: "default", run: (i) => crush(i, { reversible: false }).text },
        {
          label: "json-sample",
          run: (i) => crush(i, { reversible: false, algorithms: ["json-min", "json-sample"] }).text,
        },
      ],
    },
    {
      name: "RAG 200 chunks + 2 facts",
      ...rag,
      runs: [
        { label: "default", run: (i) => crush(i, { reversible: false }).text },
        {
          label: "near-dedup",
          run: (i) =>
            crush(i, { reversible: false, algorithms: ["whitespace", "line-dedup", "near-dedup"] })
              .text,
        },
        { label: "budget 300", run: budget(300) },
      ],
    },
    {
      name: `source code, ${codeNeedles.length} exported fns`,
      input: code,
      needles: codeNeedles,
      runs: [
        {
          label: "skeleton",
          run: (i) =>
            crush(i, {
              reversible: false,
              mode: "code",
              language: ".ts",
              algorithms: ["strip", "whitespace", "skeleton"],
            }).text,
        },
        { label: "budget 2000", run: budget(2000, { mode: "code", language: ".ts" }) },
      ],
    },
  ];

  const rows: string[][] = [];
  for (const c of cases) {
    for (const r of c.runs) {
      const out = r.run(c.input);
      const kept = c.needles.filter((n) => out.includes(n)).length;
      rows.push([
        c.name,
        r.label,
        fmt(countTokens(c.input)),
        fmt(countTokens(out)),
        `${kept}/${c.needles.length}`,
      ]);
    }
  }
  const head = ["fixture", "pipeline", "orig tok", "out tok", "facts kept"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(head));
  console.log(widths.map((w) => "─".repeat(w)).join("  "));
  for (const r of rows) console.log(line(r));
  console.log("");
}

async function readSelf(): Promise<string> {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const dir = path.dirname(fileURLToPath(import.meta.url));
  // concatenate the compiled JS of this build as a realistic code payload
  return readdirSync(dir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => {
      try {
        return readFileSync(path.join(dir, f), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
}

main().catch((e) => {
  console.error("benchmark fatal:", e);
  process.exit(1);
});
