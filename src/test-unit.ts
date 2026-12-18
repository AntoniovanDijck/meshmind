/**
 * test-unit.ts — Deterministic, offline unit tests. No network, no MCP
 * transport — pure module behavior so CI is fast and reliable. The live
 * network paths are covered separately by `npm run test:network`.
 */

import os from "node:os";
import path from "node:path";
import { promises as fs, existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Isolate the persistent store in a temp dir so tests never touch the real
// ~/.meshmind and stay deterministic. Must be set before crusher/store run.
const TEST_HOME = path.join(os.tmpdir(), `mm-test-home-${process.pid}`);
process.env.MESHMIND_HOME = TEST_HOME;

const { crush, crushToBudget, preview, retrieve, stats, countTokens, crushCode, crushWeb } =
  await import("./crusher.js");
const { scanCodebase, exportMermaid } = await import("./mapper.js");
const { normalizeUrl, dedupe, rankItems, fuse, scoreRelevance } =
  await import("./recency_engine.js");
const { skeleton, outline } = await import("./skeleton.js");
const { nearDedupe, sampleJson, focusOnQuery } = await import("./textops.js");
const { pagerank, buildRepoMap } = await import("./repomap.js");
const { putCache, getCache } = await import("./store.js");
const { detectCommunities, undirected, modularity } = await import("./community.js");
const { mineHistory, changedFiles, hotspots } = await import("./history.js");
const { findSymbol, impact, neighbors, resolveTarget, changeImpact } =
  await import("./graphquery.js");
const { execFileSync } = await import("node:child_process");
const { detectTrends } = await import("./recency_engine.js");
const { rrf, mmrOrder, bm25, percentileWithin, clusterBySimilarity, ranksDesc } =
  await import("./ranking.js");
const { readTextFile, resolveDir, isSensitive, GuardError } = await import("./guard.js");

/** Resolves to the rejection's message if `p` rejects with a GuardError, else "". */
async function guardMessage(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "";
  } catch (e) {
    return e instanceof GuardError ? e.message : "";
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
function pass(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "✅" : "❌"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function main() {
  // --- tokenizer ---
  pass(
    "countTokens uses real BPE",
    countTokens("hello world") === 2,
    `got ${countTokens("hello world")}`,
  );
  pass("countTokens empty = 0", countTokens("") === 0);

  // --- crushCode ---
  const code = "// gone\n/* gone */\nfunction f(){ return 1; }\n";
  const cc = crushCode(code);
  pass("crushCode strips comments", !cc.includes("gone") && cc.includes("function f"));

  // --- crushCode: comment syntax is language-aware ---
  const cFamily = "#include <stdio.h>\n#define N 3\nint main() { return N; } // gone\n";
  const cOut = crushCode(cFamily);
  pass(
    "crushCode keeps C preprocessor lines",
    cOut.includes("#include <stdio.h>") && cOut.includes("#define N 3") && !cOut.includes("gone"),
  );
  const rustOut = crushCode("#[derive(Debug)]\nstruct Cfg { n: i32 }\n");
  pass("crushCode keeps Rust attributes", rustOut.includes("#[derive(Debug)]"));
  const jsPrivate = "class Counter {\n  #count = 0;\n  inc() { return ++this.#count; }\n}\n";
  pass("crushCode keeps JS #private fields", crushCode(jsPrivate).includes("#count = 0;"));
  const py = "# gone\ndef half(n):\n    return n // 2  # gone too\n";
  const pyOut = crush(py, { mode: "code", algorithms: ["strip"], language: ".py" }).text;
  pass(
    "crushCode strips # comments but keeps Python floor division",
    pyOut.includes("n // 2") && !pyOut.includes("gone"),
    JSON.stringify(pyOut),
  );
  const pyGuess = crushCode("# gone\ndef f(x):\n    return x\n");
  pass("crushCode infers hash comments without a hint", !pyGuess.includes("gone"));

  // --- crushWeb ---
  const web = "<style>.x{}</style><nav>n</nav><p>Keep &amp; this</p><script>x()</script>";
  const cw = crushWeb(web);
  pass(
    "crushWeb strips boilerplate",
    cw.includes("Keep & this") && !cw.includes("x()") && !cw.includes(".x{"),
  );

  // --- reversibility + ref stability ---
  const r1 = crush("// c\nconst a = 1;\n", { mode: "code" });
  pass("crush returns cf_ ref", r1.ref.startsWith("cf_"));
  pass("retrieve recovers original", retrieve(r1.ref) === "// c\nconst a = 1;\n");
  pass("retrieve unknown ref = null", retrieve("cf_doesnotexist") === null);

  // --- store: a ref can never be used to walk out of the store ---
  writeFileSync(path.join(TEST_HOME, "leak.json"), JSON.stringify({ original: "SECRET" }));
  pass(
    "retrieve rejects path-traversal refs",
    retrieve("../leak") === null && retrieve("cf_0000000000000000/../../leak") === null,
  );
  if (process.platform !== "win32") {
    const dirMode = statSync(path.join(TEST_HOME, "originals")).mode & 0o777;
    const fileMode = statSync(path.join(TEST_HOME, "originals", `${r1.ref}.json`)).mode & 0o777;
    pass(
      "store is owner-only on disk",
      dirMode === 0o700 && fileMode === 0o600,
      `dir=${dirMode.toString(8)} file=${fileMode.toString(8)}`,
    );
  }
  const r2 = crush("// c\nconst a = 1;\n", { mode: "code" });
  pass("ref is content-addressed (stable)", r1.ref === r2.ref);

  // --- algorithms ---
  const dd = crush("a\na\na\nb\n", { algorithms: ["line-dedup"] });
  pass("line-dedup collapses", dd.text.includes("(x3)"));
  const nested = "function f() {\n  if (a) {\n    go();\n  }\n  }\n";
  const nestedOut = crush(nested, { mode: "code", algorithms: ["line-dedup"] }).text;
  pass("line-dedup never folds closing braces in code", !nestedOut.includes("(x"), nestedOut);
  const jm = crush('{"a":  1,  "b": 2}', { algorithms: ["json-min"] });
  pass("json-min minifies", jm.text === '{"a":1,"b":2}');
  const tr = crush(Array.from({ length: 50 }, (_, i) => `line${i}`).join("\n"), {
    algorithms: ["truncate"],
    maxLines: 10,
    keepFirst: 2,
    keepLast: 2,
  });
  pass(
    "truncate elides middle",
    tr.text.includes("elided") && tr.text.includes("line0") && tr.text.includes("line49"),
  );
  const sw = crush("the cat sat on the mat", { mode: "web", algorithms: ["stopwords"] });
  pass("stopwords removes filler", !/\bthe\b/.test(sw.text) && sw.text.includes("cat"));
  const sm = crush(
    "Cats are great. Cats purr loudly. The weather is nice today. Cats sleep a lot. Cats are independent animals.",
    { algorithms: ["summarize"], summaryRatio: 0.4 },
  );
  pass("summarize keeps salient sentences", sm.text.length < 110 && /Cats/.test(sm.text));

  // --- hostile input must stay linear (these used to take minutes) ---
  const N = 300_000;
  const hostile: Record<string, string> = {
    "unclosed /*": "/* a ".repeat(N / 5),
    "unclosed <script>": "<script> x ".repeat(N / 10),
    "unclosed <!--": "<!-- x ".repeat(N / 7),
    "space run": "a" + " ".repeat(N) + "b",
    "bracket run": "[".repeat(N),
    "blank lines": "\n".repeat(N),
    "letter run": "a".repeat(N),
  };
  const started = Date.now();
  for (const text of Object.values(hostile)) {
    for (const mode of ["code", "web"] as const) crush(text, { mode, reversible: false });
  }
  const elapsed = Date.now() - started;
  pass("pathological input compresses in linear time", elapsed < 10_000, `${elapsed} ms`);
  pass(
    "markdown links reduce to their label",
    crushWeb("see [the docs](https://x.y/z) ![logo](a.png) and [[x]") === "see the docs and [[x]",
    JSON.stringify(crushWeb("see [the docs](https://x.y/z) ![logo](a.png) and [[x]")),
  );
  pass(
    "html tags are stripped, block tags break lines",
    crushWeb("<p>one</p><b>two</b> 1 < 2").replace(/\s+/g, " ").trim() === "one two 1 < 2",
  );

  // --- savings metrics sane ---
  const big = crush("<div>" + "x ".repeat(200) + "</div>", { mode: "web" });
  pass(
    "savings metrics computed",
    big.savedPercent >= 0 && big.crushedTokens <= big.originalTokens,
  );

  // --- persistent store: ref grows + session stats track ---
  const before = stats().session.cachedRefs;
  const persistRes = crush("unique-persist-" + Date.now(), { mode: "web" });
  pass(
    "cache grows + session stats track",
    stats().session.cachedRefs >= before && stats().session.calls > 0,
  );

  // --- persistence: original lives on disk + survives a fresh module read ---
  pass(
    "original persisted to disk under MESHMIND_HOME",
    existsSync(path.join(TEST_HOME, "originals", `${persistRes.ref}.json`)),
  );
  // re-import the store module fresh (simulates a new process) and retrieve
  const freshStore = await import(`./store.js?fresh=${Date.now()}`);
  pass(
    "ref retrievable after simulated restart",
    freshStore.getOriginal(persistRes.ref)?.startsWith("unique-persist-") === true,
  );

  // --- lifetime stats accumulate + carry timestamps ---
  const life = stats().lifetime;
  pass(
    "lifetime stats accumulate",
    life.calls >= stats().session.calls && typeof life.firstSeen === "string",
    `lifetime.calls=${life.calls}`,
  );

  // --- budget mode: escalates to fit a token budget ---
  const bigLog = Array.from({ length: 400 }, (_, i) =>
    i % 3 === 0 ? "ERROR connection refused" : `event ${i} processed ok at node-${i % 7}`,
  ).join("\n");
  const budget = crushToBudget(bigLog, 80, { mode: "code" });
  pass(
    "crushToBudget fits the token budget",
    budget.hitBudget && budget.crushedTokens <= 80,
    `${budget.originalTokens}→${budget.crushedTokens} tok, stages=${budget.escalation.length}`,
  );
  pass("crushToBudget returns a real ref", retrieve(budget.ref) === bigLog);
  // One enormous line defeats line-based truncation; the token cap must hold.
  const oneLine = Array.from({ length: 3000 }, (_, i) => `k${i}=value${i}`).join(" ");
  const capped = crushToBudget(oneLine, 50, { mode: "code" });
  pass(
    "crushToBudget honours the budget on a single huge line",
    capped.hitBudget && capped.crushedTokens <= 50 && capped.text.includes("elided"),
    `${capped.originalTokens}→${capped.crushedTokens} tok`,
  );
  const tiny = crushToBudget(oneLine, 5, { mode: "code" });
  pass("crushToBudget honours a tiny budget", tiny.crushedTokens <= 5, `${tiny.crushedTokens} tok`);

  // --- preview: per-step breakdown, no ref stored, no stats change ---
  const refsBefore = stats().session.cachedRefs;
  const callsBefore = stats().session.calls;
  const prev = preview("// c\n\n\nconst a=1;\n\n\nconst b=2;\n", { mode: "code" });
  pass(
    "preview returns per-step breakdown",
    Array.isArray(prev.steps) && prev.steps.length > 0 && prev.steps[0].algo === "strip",
  );
  pass(
    "preview does not store a ref or touch stats",
    stats().session.cachedRefs === refsBefore && stats().session.calls === callsBefore,
  );

  // --- mapper: scan this project's src (offline) ---
  const map = await scanCodebase(__dirname.replace(/build$/, "src"));
  pass("scanCodebase finds files", map.fileCount > 0 && map.astFiles > 0);
  pass("scanCodebase builds edges", map.edges.length > 0);
  pass(
    "scanCodebase follows dynamic import()",
    (map.dependencies["test-unit.ts"] ?? []).includes("crusher.ts"),
  );
  pass("scanCodebase clusters", map.analysis.communityCount >= 1);
  pass(
    "scanCodebase confidence labels",
    map.edges.some((e) => e.confidence === "EXTRACTED"),
  );

  // --- mapper: ast-grep multi-language (offline, temp fixtures) ---
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mm-unit-"));
  await fs.writeFile(path.join(dir, "a.py"), "def foo():\n    return 1\nclass Bar:\n    pass\n");
  await fs.writeFile(path.join(dir, "b.rs"), "fn main() { foo(); }\nstruct Cfg { n: i32 }\n");
  const m2 = await scanCodebase(dir);
  const syms = m2.nodes.filter((n) => n.kind === "symbol").map((n) => n.label);
  pass(
    "ast-grep python+rust symbols",
    syms.includes("foo") && syms.includes("Bar") && syms.includes("Cfg"),
    `[${syms.join(",")}]`,
  );
  await fs.rm(dir, { recursive: true, force: true });

  // --- mermaid export ---
  pass("exportMermaid produces graph", exportMermaid(map).startsWith("graph LR"));
  const dupDir = await fs.mkdtemp(path.join(os.tmpdir(), "mm-mermaid-"));
  await fs.mkdir(path.join(dupDir, "a"));
  await fs.mkdir(path.join(dupDir, "b"));
  await fs.writeFile(path.join(dupDir, "a", "index.ts"), 'import "../b/index.js";\n');
  await fs.writeFile(path.join(dupDir, "b", "index.ts"), "export const x = 1;\n");
  const mermaid = exportMermaid(await scanCodebase(dupDir));
  pass(
    "exportMermaid disambiguates shared basenames",
    mermaid.includes('"a/index.ts"') &&
      mermaid.includes('"b/index.ts"') &&
      /n\d+ --> n\d+/.test(mermaid),
    mermaid.replace(/\n/g, " | "),
  );
  await fs.rm(dupDir, { recursive: true, force: true });

  // --- research: dedupe must not merge distinct pages on one site ---
  pass(
    "normalizeUrl keeps identifying query params, drops tracking",
    normalizeUrl("https://news.ycombinator.com/item?id=1") !==
      normalizeUrl("https://news.ycombinator.com/item?id=2") &&
      normalizeUrl("https://www.youtube.com/watch?v=AbC&utm_source=x#t=1") ===
        normalizeUrl("https://youtube.com/watch?v=AbC"),
  );
  const deduped = dedupe([
    {
      source: "hackernews",
      title: "Ask HN: one",
      url: "https://news.ycombinator.com/item?id=1",
      text: "",
    },
    {
      source: "hackernews",
      title: "Ask HN: two",
      url: "https://news.ycombinator.com/item?id=2",
      text: "",
    },
    { source: "reddit", title: "Dup", url: "https://example.com/post?utm_source=a", text: "" },
    { source: "lobsters", title: "Dup again", url: "https://example.com/post/", text: "" },
  ]);
  pass("dedupe keeps distinct items, drops true duplicates", deduped.length === 3);

  // --- skeleton ---
  const tsSrc =
    'import x from "./y.js";\n' +
    "export function add(a: number, b: number): number {\n  const c = a + b;\n  return c;\n}\n" +
    "export class Foo {\n  run(n: number) { for (let i = 0; i < n; i++) { log(i); } }\n}\n" +
    "interface I { a: string }\n";
  const tsSk = skeleton(tsSrc, ".ts");
  pass(
    "skeleton (TS) keeps signatures, imports and types, elides bodies",
    tsSk.includes("export function add(a: number, b: number): number { … }") &&
      tsSk.includes("run(n: number) { … }") &&
      tsSk.includes("interface I { a: string }") &&
      tsSk.includes('import x from "./y.js"') &&
      !tsSk.includes("const c"),
    JSON.stringify(tsSk),
  );
  const pySk = skeleton("class A:\n    def m(self, y):\n        return y * 2\n", ".py");
  pass(
    "skeleton (Python) elides method bodies to ...",
    pySk.includes("def m(self, y):") && pySk.includes("...") && !pySk.includes("y * 2"),
    JSON.stringify(pySk),
  );
  const goSk = skeleton('package main\nfunc main() { x("héé") }\n', ".go");
  pass(
    "skeleton (Go) handles non-ASCII without off-by-one",
    goSk.trim().endsWith("func main() { … }"),
    JSON.stringify(goSk),
  );
  const javaSk = skeleton(
    "public class A {\n  public int get(int y) throws IOException {\n    if (y > 0) { return y; }\n    return 0;\n  }\n}",
    ".java",
  );
  pass(
    "skeleton (brace fallback) elides Java method bodies, keeps class",
    javaSk.includes("public int get(int y) throws IOException { … }") &&
      javaSk.includes("public class A {") &&
      !javaSk.includes("return 0"),
    JSON.stringify(javaSk),
  );
  pass("skeleton leaves unbalanced input alone", skeleton("int f() { {", ".c") === "int f() { {");
  const ol = outline(tsSrc, ".ts").map((e) => e.name);
  pass(
    "outline lists declarations",
    ol.includes("add") && ol.includes("Foo") && ol.includes("Foo.run") && ol.includes("I"),
    ol.join(","),
  );
  const codeBudget = crushToBudget(
    Array.from(
      { length: 60 },
      (_, i) =>
        `export function fn${i}(a: number): number {\n  const v = a * ${i};\n  if (v > 10) {\n    return v - 1;\n  }\n  return v + ${i};\n}\n`,
    ).join("\n"),
    800,
    { mode: "code", language: ".ts", reversible: false },
  );
  pass(
    "budget mode uses skeleton for code before lossy prose steps",
    codeBudget.hitBudget &&
      codeBudget.escalation.some((l) => l.includes("skeleton")) &&
      codeBudget.text.includes("export function fn59(a: number): number { … }"),
    codeBudget.escalation.join(" | "),
  );

  // --- ranking primitives ---
  pass("ranksDesc gives ties the same rank", ranksDesc([5, 9, 5, 1]).join() === "1,0,1,3");
  const fusedScores = rrf([
    { values: [3, 2, 1], weight: 1 },
    { values: [1, 2, 3], weight: 1 },
    { values: [2, 3, 1], weight: 1 },
  ]);
  pass(
    "rrf rewards consistent rank",
    fusedScores[1] > fusedScores[0] && fusedScores[1] > fusedScores[2],
  );
  const pct = percentileWithin([1000, 10, 5, 1], ["github", "github", "lobsters", "lobsters"]);
  pass(
    "percentileWithin normalizes per source",
    pct[0] === 1 && pct[2] === 1 && pct[1] === 0 && pct[3] === 0,
  );
  const bmScores = bm25(["rust"], [["rust", "async"], ["python"], ["rust", "rust", "rust"]]);
  pass(
    "bm25 scores matching docs only",
    bmScores[1] === 0 && bmScores[0] > 0 && bmScores[2] > bmScores[0],
  );
  const dupSim = (i: number, j: number) => (i < 2 && j < 2 ? 1 : 0);
  const order = mmrOrder([1, 0.99, 0.5], dupSim, 0.5);
  pass("mmrOrder demotes a near-duplicate", order.join() === "0,2,1", order.join());
  const clusters = clusterBySimilarity(
    4,
    (i, j) => (Math.abs(i - j) === 1 && i + j !== 3 ? 1 : 0),
    0.5,
  );
  pass(
    "clusterBySimilarity is transitive and order-free",
    clusters.length === 2 && clusters.some((c) => c.join() === "0,1"),
    JSON.stringify(clusters),
  );

  // --- research ranking end to end (offline) ---
  const now = Date.parse("2026-06-16T00:00:00Z");
  const sample = [
    {
      source: "github" as const,
      title: "Unrelated repo about cooking",
      url: "https://github.com/a/b",
      text: "",
      score: 50_000,
      createdAt: "2026-06-10T00:00:00Z",
    },
    {
      source: "lobsters" as const,
      title: "Bun HTTP server benchmarks",
      url: "https://l/1",
      text: "bun is fast",
      score: 30,
      createdAt: "2026-06-15T00:00:00Z",
    },
    {
      source: "hackernews" as const,
      title: "Bun HTTP server benchmarks vs Node",
      url: "https://h/1",
      text: "",
      score: 400,
      createdAt: "2026-06-14T00:00:00Z",
    },
    {
      source: "reddit" as const,
      title: "Why we moved our API to Bun",
      url: "https://r/1",
      text: "bun runtime",
      score: 120,
      createdAt: "2026-06-01T00:00:00Z",
    },
  ];
  scoreRelevance("bun benchmarks", sample);
  const { themes, boost } = fuse(sample);
  const ranked = rankItems(sample, boost, now);
  pass(
    "rankItems: raw star counts can't beat relevance",
    ranked[ranked.length - 1].title.startsWith("Unrelated"),
    ranked.map((r) => r.title).join(" | "),
  );
  pass(
    "fuse: corroborated theme across two sources",
    themes.some((t) => t.corroborated && t.sources.length === 2),
    JSON.stringify(themes),
  );

  // --- near-dedup / json-sample / focus ---
  const para =
    "The Model Context Protocol lets agents connect to tools and data sources over stdio or HTTP.";
  const ragText =
    Array.from({ length: 30 }, (_, i) => `[chunk ${i}]\n${para} ${para}`).join("\n\n") +
    "\n\nA unique fact: the launch moved to the ninth of March because of the audit.";
  const nd = nearDedupe(ragText);
  pass(
    "nearDedupe drops near-copies, keeps the unique block",
    countTokens(nd) < countTokens(ragText) / 10 && nd.includes("ninth of March"),
    `${countTokens(ragText)}→${countTokens(nd)}`,
  );
  pass(
    "nearDedupe leaves distinct text alone",
    nearDedupe("alpha beta\n\ngamma delta") === "alpha beta\n\ngamma delta",
  );
  const rows = Array.from({ length: 500 }, (_, i) => ({
    id: i,
    ms: i === 321 ? 90_000 : 10 + (i % 5),
    error: i === 77 ? "boom" : null,
  }));
  const sj = sampleJson(JSON.stringify(rows));
  pass(
    "sampleJson keeps boundaries, errors and outliers",
    sj.includes('"id":0,') &&
      sj.includes('"id":499') &&
      sj.includes('"id":77') &&
      sj.includes('"id":321') &&
      sj.includes("omitted") &&
      JSON.parse(sj).length < 20,
  );
  pass("sampleJson ignores non-JSON", sampleJson("not json [") === "not json [");
  const doc = Array.from({ length: 12 }, (_, i) =>
    i === 7
      ? "The retry policy uses exponential backoff with jitter capped at thirty seconds for every client."
      : `Section ${i} talks about colour palettes, typography choices and spacing rules for the marketing site.`,
  ).join("\n\n");
  const fo = focusOnQuery(doc, "retry backoff", { countTokens, budgetTokens: 60 });
  pass(
    "focusOnQuery keeps the relevant block within budget",
    fo.includes("exponential backoff") && countTokens(fo) < countTokens(doc) / 2,
    fo.slice(0, 120),
  );
  const logText = Array.from({ length: 300 }, (_, i) =>
    i === 211 ? "ERROR disk /dev/sda1 full on db-primary" : `INFO request ${i} ok in ${i % 9}ms`,
  ).join("\n");
  const logBudget = crushToBudget(logText, 120, { query: "disk full", reversible: false });
  pass(
    "budget + query keeps a needle in a log",
    logBudget.hitBudget && logBudget.text.includes("/dev/sda1 full"),
    logBudget.escalation.join(" | "),
  );

  // --- repo map ---
  const pr = pagerank(
    ["a", "b", "c"],
    new Map([
      ["a", new Map([["c", 1]])],
      ["b", new Map([["c", 1]])],
    ]),
  );
  const prSum = [...pr.values()].reduce((x, y) => x + y, 0);
  pass(
    "pagerank sums to 1 and ranks the shared target first",
    Math.abs(prSum - 1) < 1e-6 && pr.get("c")! > pr.get("a")!,
  );
  const prFocus = pagerank(["a", "b", "c"], new Map([["a", new Map([["b", 1]])]]), new Set(["a"]));
  pass(
    "personalized pagerank favours the focus and its neighbours",
    prFocus.get("c")! < prFocus.get("b")!,
  );
  const srcMap = await scanCodebase(path.join(__dirname, "..", "src"));
  const rmap = await buildRepoMap(srcMap, { targetTokens: 400, countTokens });
  pass(
    "repo map fits its budget and shows ranked signatures",
    rmap.tokens <= 400 && rmap.shownSymbols > 5 && rmap.text.includes("{ … }"),
    `${rmap.tokens} tok, ${rmap.shownSymbols}/${rmap.totalSymbols}`,
  );
  const rmapFocus = await buildRepoMap(srcMap, {
    targetTokens: 200,
    countTokens,
    focus: ["ranking.ts"],
  });
  pass(
    "repo map focus puts the focus file first",
    rmapFocus.text.startsWith("ranking.ts:") || rmapFocus.text.startsWith("ranking.ts"),
    rmapFocus.text.split("\n")[0],
  );

  // --- cache + trends ---
  putCache("research", "k1", { a: 1 });
  pass(
    "cache round-trips and respects max age",
    (getCache<{ a: number }>("research", "k1", 60_000)?.a ?? 0) === 1 &&
      getCache("research", "k1", -1) === null &&
      getCache("research", "missing") === null,
  );
  const nowT = Date.parse("2026-06-30T00:00:00Z");
  const mk = (d: string) => ({
    source: "reddit" as const,
    title: "",
    url: "",
    text: "",
    createdAt: d,
  });
  const trendItems = new Map([
    [
      "bun",
      new Set([mk("2026-06-28T00:00:00Z"), mk("2026-06-29T00:00:00Z"), mk("2026-06-27T00:00:00Z")]),
    ],
    [
      "deno",
      new Set([
        mk("2026-06-29T00:00:00Z"),
        mk("2026-06-05T00:00:00Z"),
        mk("2026-06-06T00:00:00Z"),
        mk("2026-06-07T00:00:00Z"),
        mk("2026-06-08T00:00:00Z"),
        mk("2026-06-28T00:00:00Z"),
      ]),
    ],
  ]);
  const trends = detectTrends(trendItems, new Map([["bun", "Bun"]]), 30, nowT);
  pass(
    "detectTrends flags a burst, not a steady term",
    trends.length === 1 && trends[0].term === "Bun" && trends[0].recent === 3,
    JSON.stringify(trends),
  );

  // --- communities ---
  const twoCliques: [string, string, number][] = [];
  for (const grp of [
    ["a", "b", "c", "d"],
    ["w", "x", "y", "z"],
  ])
    for (let i = 0; i < grp.length; i++)
      for (let j = i + 1; j < grp.length; j++) twoCliques.push([grp[i], grp[j], 1]);
  twoCliques.push(["d", "w", 1]); // one bridge
  const cg = undirected(["a", "b", "c", "d", "w", "x", "y", "z", "lonely"], twoCliques);
  const comm = detectCommunities(cg);
  pass(
    "detectCommunities splits two bridged cliques, isolates a lone node",
    comm.get("a") === comm.get("d") &&
      comm.get("w") === comm.get("z") &&
      comm.get("a") !== comm.get("w") &&
      comm.get("lonely") !== comm.get("a") &&
      modularity(cg, comm) > 0.3,
    JSON.stringify([...comm]),
  );
  pass(
    "detectCommunities is deterministic",
    JSON.stringify([...detectCommunities(cg)]) === JSON.stringify([...comm]),
  );

  // --- git history + graph queries on a throwaway repo ---
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "mm-git-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  let gitOk = true;
  try {
    git("init", "-q");
  } catch {
    gitOk = false;
  }
  if (gitOk) {
    await fs.writeFile(
      path.join(repo, "util.ts"),
      "export function helper(x: number): number {\n  return x + 1;\n}\n",
    );
    await fs.writeFile(
      path.join(repo, "app.ts"),
      'import { helper } from "./util.js";\nexport function run() {\n  return helper(1);\n}\n',
    );
    await fs.writeFile(path.join(repo, "cli.ts"), 'import { run } from "./app.js";\nrun();\n');
    await fs.writeFile(path.join(repo, "config.ts"), "export const LIMIT = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    for (let i = 2; i <= 4; i++) {
      await fs.writeFile(path.join(repo, "config.ts"), `export const LIMIT = ${i};\n`);
      await fs.writeFile(
        path.join(repo, "util.ts"),
        `export function helper(x: number): number {\n  return x + ${i};\n}\n`,
      );
      git("commit", "-q", "-am", `bump ${i}`);
    }
    const hist = await mineHistory(repo);
    const pair = hist?.coChange.find((c) => [c.a, c.b].sort().join() === "config.ts,util.ts");
    pass(
      "mineHistory finds co-change coupling",
      (pair?.together ?? 0) >= 3,
      JSON.stringify(hist?.coChange),
    );
    pass(
      "hotspots rank the most-changed file first",
      hist !== null &&
        hotspots(
          hist,
          new Map([
            ["util.ts", 3],
            ["config.ts", 1],
            ["app.ts", 4],
          ]),
        )[0].file === "util.ts",
    );

    const gmap = await scanCodebase(repo);
    pass(
      "scan marks import-less co-change as hidden coupling",
      gmap.analysis.coChange?.some((c) => c.hidden && [c.a, c.b].includes("config.ts")) === true,
    );
    const callEdge = gmap.edges.find((e) => e.relation === "calls" && e.source === "app.ts");
    pass(
      "TS calls resolve through imports",
      callEdge?.target === "util.ts::helper",
      JSON.stringify(callEdge),
    );
    const fs1 = await findSymbol(gmap, "helper");
    pass(
      "findSymbol returns signature and callers",
      fs1[0]?.callers.includes("app.ts") && /helper\(x: number\)/.test(fs1[0]?.signature ?? ""),
    );
    const imp = impact(gmap, resolveTarget(gmap, "helper"), 3);
    pass(
      "impact walks callers transitively by depth",
      imp.levels[0]?.files.some((f) => f.file === "app.ts") &&
        imp.levels[1]?.files.some((f) => f.file === "cli.ts") &&
        imp.coChanged.some((c) => c.file === "config.ts"),
      JSON.stringify(imp),
    );
    const nb = neighbors(gmap, resolveTarget(gmap, "app.ts"), { direction: "out" });
    pass(
      "neighbors out from a file",
      nb.some((s) => s.to === "util.ts") && nb.every((s) => s.direction === "out"),
    );
    const rescan = await scanCodebase(repo);
    pass("second scan reuses the persistent index", (rescan.indexHits ?? 0) === rescan.fileCount);

    await fs.writeFile(
      path.join(repo, "util.ts"),
      "export function helper(x: number): number {\n  return x * 2;\n}\n",
    );
    const ch = await changedFiles(repo);
    const ci = await changeImpact(await scanCodebase(repo), ch ?? []);
    pass(
      "detect changes maps a diff to the touched function and its dependents",
      ci.changed.some((c) => c.file === "util.ts" && c.symbols.includes("helper")) &&
        ci.impact.levels[0]?.files.some((f) => f.file === "app.ts"),
      JSON.stringify(ci.changed),
    );
    pass(
      "changedFiles rejects option-looking refs",
      (await changedFiles(repo, "--output=/tmp/x")) === null,
    );
  } else {
    console.log("⏭️  git not available — history tests skipped");
  }
  await fs.rm(repo, { recursive: true, force: true });

  // --- guard: filesystem arguments ---
  const gdir = await fs.mkdtemp(path.join(os.tmpdir(), "mm-guard-"));
  await fs.writeFile(path.join(gdir, ".env"), "TOKEN=abc\n");
  await fs.writeFile(path.join(gdir, "ok.txt"), "hello\n");
  pass(
    "isSensitive flags credential-shaped paths",
    isSensitive("/x/.env.local") &&
      isSensitive("/home/u/.ssh/id_ed25519") &&
      isSensitive("/home/u/.aws/credentials") &&
      !isSensitive("/x/src/environment.ts"),
  );
  pass(
    "readTextFile refuses secret files",
    (await guardMessage(readTextFile(path.join(gdir, ".env")))).includes("credential"),
  );
  pass(
    "readTextFile reports a missing file",
    (await guardMessage(readTextFile(path.join(gdir, "nope.txt")))).includes("not found"),
  );
  pass(
    "resolveDir rejects a file",
    (await guardMessage(resolveDir(path.join(gdir, "ok.txt")))).includes("Not a directory"),
  );
  process.env.MESHMIND_ALLOWED_ROOTS = gdir;
  const inside = await readTextFile(path.join(gdir, "ok.txt"));
  const outside = await guardMessage(readTextFile(fileURLToPath(import.meta.url)));
  let viaSymlink = "skipped";
  try {
    await fs.symlink(fileURLToPath(import.meta.url), path.join(gdir, "link.txt"));
    viaSymlink = await guardMessage(readTextFile(path.join(gdir, "link.txt")));
  } catch {
    /* symlinks unavailable (Windows without privilege) */
  }
  delete process.env.MESHMIND_ALLOWED_ROOTS;
  pass(
    "MESHMIND_ALLOWED_ROOTS confines reads (symlinks included)",
    inside.text === "hello\n" &&
      outside.includes("MESHMIND_ALLOWED_ROOTS") &&
      (viaSymlink === "skipped" || viaSymlink.includes("MESHMIND_ALLOWED_ROOTS")),
  );
  await fs.rm(gdir, { recursive: true, force: true });

  try {
    rmSync(TEST_HOME, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }

  console.log(failures ? `\n${failures} unit test(s) failed.\n` : "\nAll unit tests passed.\n");
  if (failures) process.exit(1);
}

main().catch((e) => {
  console.error("test-unit fatal:", e);
  process.exit(1);
});
