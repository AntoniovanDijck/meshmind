/**
 * skeleton.ts — Collapse code to its outline: imports, types and signatures
 * stay, function bodies become `{ … }`.
 *
 * Why: an agent deciding *where* to look rarely needs the bodies. Repomix's
 * `--compress` and headroom's CodeCompressor do the same thing; on ordinary
 * source it removes far more tokens than stripping comments or stopwords, and
 * it keeps every name the agent might grep for.
 *
 *   - TS/JS/TSX/JSX → the TypeScript compiler API (already a dependency)
 *   - Python/Go/Rust → ast-grep grammars (already a dependency)
 *   - other brace languages → a conservative brace-matching fallback
 *
 * Every path is lossless about *names*: if anything fails, the input comes
 * back unchanged rather than half-elided.
 */

import ts from "typescript";
import { parseTree } from "./astgrep.js";

const TS_JS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const BODY = "{ … }";

/** One declaration in a file's outline (used by repo_map). */
export interface OutlineEntry {
  name: string;
  kind: "function" | "class" | "method" | "type" | "variable";
  /** 1-based line where the declaration starts. */
  line: number;
  /** The declaration with its body elided, on as few lines as it needs. */
  signature: string;
}

/* ---- TypeScript / JavaScript ------------------------------------------- */

function tsSource(text: string, ext: string): ts.SourceFile {
  const kind = ext === ".tsx" || ext === ".jsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile("f" + ext, text, ts.ScriptTarget.Latest, true, kind);
}

/** Byte ranges of every function-like body that is not nested in another. */
function tsBodyRanges(sf: ts.SourceFile): [number, number][] {
  const ranges: [number, number][] = [];
  const visit = (node: ts.Node): void => {
    const body = (node as { body?: ts.Node }).body;
    const fnLike =
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node);
    if (fnLike && body && ts.isBlock(body) && body.statements.length > 0) {
      ranges.push([body.getStart(sf), body.getEnd()]);
      return; // nested functions vanish with their parent's body
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return ranges;
}

function applyRanges(text: string, ranges: [number, number][], fill: string): string {
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let i = 0;
  for (const [s, e] of ranges) {
    if (s < i) continue; // overlapping (shouldn't happen) — keep the outer cut
    out += text.slice(i, s) + fill;
    i = e;
  }
  return out + text.slice(i);
}

function skeletonTs(text: string, ext: string): string {
  return applyRanges(text, tsBodyRanges(tsSource(text, ext)), BODY);
}

function tsOutline(text: string, ext: string): OutlineEntry[] {
  const sf = tsSource(text, ext);
  const out: OutlineEntry[] = [];
  const sig = (node: ts.Node): string => {
    const ranges = tsBodyRanges(sf).filter(
      ([s, e]) => s >= node.getStart(sf) && e <= node.getEnd(),
    );
    const start = node.getStart(sf);
    const shifted = ranges.map(([s, e]) => [s - start, e - start] as [number, number]);
    return oneLine(applyRanges(node.getText(sf), shifted, BODY));
  };
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visitTop = (st: ts.Statement): void => {
    if (ts.isFunctionDeclaration(st) && st.name) {
      out.push({ name: st.name.text, kind: "function", line: line(st), signature: sig(st) });
    } else if (ts.isClassDeclaration(st) && st.name) {
      const head = st.getText(sf).split("{")[0].trim() + " {";
      out.push({ name: st.name.text, kind: "class", line: line(st), signature: oneLine(head) });
      for (const m of st.members) {
        const name = m.name && ts.isIdentifier(m.name) ? m.name.text : undefined;
        if (!name) continue;
        const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) : undefined;
        if (mods?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword)) continue;
        out.push({
          name: `${st.name.text}.${name}`,
          kind: "method",
          line: line(m),
          signature: "  " + sig(m),
        });
      }
    } else if (
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isEnumDeclaration(st)
    ) {
      out.push({ name: st.name.text, kind: "type", line: line(st), signature: sig(st) });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const fn =
          d.initializer &&
          (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer));
        out.push({
          name: d.name.text,
          kind: fn ? "function" : "variable",
          line: line(st),
          signature: fn ? sig(st) : clip(oneLine(st.getText(sf)), 160),
        });
      }
    }
  };
  for (const st of sf.statements) visitTop(st);
  return out;
}

/* ---- Python / Go / Rust via ast-grep ------------------------------------ */

const AG_SPECS: Record<string, { fn: string[]; cls: string[]; fill: string }> = {
  ".py": { fn: ["function_definition"], cls: ["class_definition"], fill: "..." },
  ".pyi": { fn: ["function_definition"], cls: ["class_definition"], fill: "..." },
  ".go": {
    fn: ["function_declaration", "method_declaration", "func_literal"],
    cls: [],
    fill: BODY,
  },
  ".rs": { fn: ["function_item", "closure_expression"], cls: [], fill: BODY },
};

function agBodyRanges(text: string, ext: string): [number, number][] | null {
  const spec = AG_SPECS[ext];
  const root = spec && parseTree(text, ext);
  if (!root) return null;
  const ranges: [number, number][] = [];
  for (const kind of spec.fn) {
    for (const node of root.findAll({ rule: { kind } })) {
      const body = node.field("body");
      if (!body) continue;
      const r = body.range();
      ranges.push([r.start.index, r.end.index]);
    }
  }
  // keep only outermost
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const outer: [number, number][] = [];
  for (const r of ranges) {
    const last = outer[outer.length - 1];
    if (last && r[0] >= last[0] && r[1] <= last[1]) continue;
    outer.push(r);
  }
  return outer;
}

function skeletonAstGrep(text: string, ext: string): string | null {
  const ranges = agBodyRanges(text, ext);
  if (!ranges) return null;
  const toStr = byteToStringIndex(text);
  return applyRanges(
    text,
    ranges.map(([s, e]) => [toStr(s), toStr(e)] as [number, number]),
    AG_SPECS[ext].fill,
  );
}

function astGrepOutline(text: string, ext: string): OutlineEntry[] | null {
  const spec = AG_SPECS[ext];
  const root = spec && parseTree(text, ext);
  if (!root) return null;
  const toStr = byteToStringIndex(text);
  const out: OutlineEntry[] = [];
  const kinds: [string, OutlineEntry["kind"]][] = [
    ...spec.cls.map((k) => [k, "class"] as [string, OutlineEntry["kind"]]),
    ...spec.fn
      .filter((k) => !/literal|closure/.test(k))
      .map((k) => [k, "function"] as [string, OutlineEntry["kind"]]),
    ...(ext === ".go"
      ? ([["type_spec", "type"]] as [string, OutlineEntry["kind"]][])
      : ext === ".rs"
        ? (["struct_item", "enum_item", "trait_item", "type_item"].map((k) => [k, "type"]) as [
            string,
            OutlineEntry["kind"],
          ][])
        : []),
  ];
  for (const [kind, k] of kinds) {
    for (const node of root.findAll({ rule: { kind } })) {
      const name = node.field("name")?.text();
      if (!name) continue;
      const r = node.range();
      const s = toStr(r.start.index);
      const body = node.field("body");
      let sigText: string;
      if (body && k !== "type") {
        const b = body.range();
        sigText = text.slice(s, toStr(b.start.index)).trimEnd();
        sigText += k === "class" ? "" : " " + spec.fill;
      } else {
        sigText = text.slice(s, toStr(r.end.index));
      }
      out.push({ name, kind: k, line: r.start.line + 1, signature: clip(oneLine(sigText), 200) });
    }
  }
  out.sort((a, b) => a.line - b.line);
  return out;
}

/**
 * ast-grep's napi `Pos.index` is documented as a byte offset, but in practice
 * (0.43) it counts UTF-16 code units — the same unit JS strings index by.
 * Verified by the non-ASCII skeleton test in test-unit.ts.
 */
function byteToStringIndex(_text: string): (i: number) => number {
  return (i) => i;
}

/* ---- generic brace fallback -------------------------------------------- */

const CONTROL = /\b(if|for|while|switch|catch|else|do|try|return|synchronized|using|lock)\s*$/;

/**
 * For brace languages without a parser here (Java, C#, C/C++, Kotlin, Swift…):
 * elide the body of every `{` whose header looks like a function signature
 * (`name(args) {`, optionally `throws X` / `-> T` / `: T`). Bails out on
 * unbalanced braces.
 */
function skeletonBraces(text: string): string {
  const cuts: [number, number][] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open === -1) break;
    const lineStart = text.lastIndexOf("\n", open - 1) + 1;
    const prevLineStart = text.lastIndexOf("\n", Math.max(0, lineStart - 2)) + 1;
    const header = text.slice(prevLineStart, open).replace(/\s+/g, " ").trim();
    const looksLikeFn =
      /\)\s*(const|noexcept|override|throws [\w.<>, ]+|->\s*[\w:<>&*, ]+|:\s*[\w.<>?, ]+)?\s*$/.test(
        header,
      ) &&
      !CONTROL.test(header.replace(/\(.*$/, "").trim()) &&
      /[A-Za-z_]\w*\s*\(/.test(header);
    if (!looksLikeFn) {
      i = open + 1;
      continue;
    }
    let depth = 0;
    let j = open;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) break;
    }
    if (depth !== 0) return text; // unbalanced: don't risk it
    if (text.slice(open + 1, j).trim()) cuts.push([open, j + 1]);
    i = j + 1;
  }
  return applyRanges(text, cuts, BODY);
}

/* ---- public API ---------------------------------------------------------- */

function oneLine(s: string): string {
  return s
    .replace(/\s*\n\s*/g, " ")
    .replace(/([([<]) /g, "$1")
    .replace(/,? ([)\]>])/g, "$1")
    .trim();
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** Guess a parser for text that came without a file extension. */
function guessExt(text: string): string {
  if (/^\s*(def|class)\s+\w+.*:\s*$/m.test(text) && !/[{};]\s*$/m.test(text)) return ".py";
  if (/^\s*func\s+(\(\w+ \*?\w+\)\s*)?\w+\(/m.test(text) && /^package \w+/m.test(text))
    return ".go";
  if (/^\s*(pub\s+)?fn\s+\w+/m.test(text)) return ".rs";
  if (/^\s*(public|private|protected)\s+(static\s+)?[\w<>[\]]+\s+\w+\s*\(/m.test(text)) return "";
  return ".ts";
}

/**
 * Collapse function bodies to `{ … }` (or `...` in Python). `ext` is the file
 * extension when known. Returns the input unchanged when nothing can be done
 * safely.
 */
export function skeleton(text: string, ext?: string): string {
  const e = (ext ?? guessExt(text)).toLowerCase();
  try {
    if (TS_JS.has(e)) {
      const out = skeletonTs(text, e);
      // A TS parse of something that isn't TS can still "succeed"; only trust
      // it if it actually found bodies to elide.
      if (out !== text || ext) return out;
      return skeletonBraces(text);
    }
    if (e in AG_SPECS) return skeletonAstGrep(text, e) ?? skeletonBraces(text);
    return skeletonBraces(text);
  } catch {
    return text;
  }
}

/** Declarations in a file, with elided signatures — the units repo_map ranks. */
export function outline(text: string, ext: string): OutlineEntry[] {
  const e = ext.toLowerCase();
  try {
    if (TS_JS.has(e)) return tsOutline(text, e);
    if (e in AG_SPECS) return astGrepOutline(text, e) ?? [];
  } catch {
    /* fall through */
  }
  return [];
}
