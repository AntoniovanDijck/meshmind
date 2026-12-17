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
const { normalizeUrl, dedupe } = await import("./recency_engine.js");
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
