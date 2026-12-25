/**
 * Code that is one step only because the main thread runs it without a break (docs/v2/kernel/db/async-db.md stage 1):
 * it reads the database and then writes, or writes several times, outside a transaction. Once queries are awaited,
 * other work can come in between. `node scripts/atomic-units.ts` lists what is left, by module and by what keeps it
 * from being wrapped as it is; `--json <file>` writes every one with its place; `--update-baseline` records the counts
 * the guard (test/structure/atomic-units.test.ts) lets only shrink.
 *
 * How: every function is a row of steps in source order, split where it awaits. What one arm of an `if` does does not
 * come before the other arm, nor, when that arm returns, before what follows (a branch that awaits is not told apart). A function called without await is
 * its own steps, put in place. A stretch between two awaits that reads and then writes is a unit; when all of it is in
 * one function called there, that function is.
 *
 * `@apart` in the comment on a function: what it reads and writes needs no one step, with why (when a token was last
 * used). It is no unit, and nothing in the stretches that call it.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BASELINE = "scripts/atomic-units-baseline.json";

/** Why wrapping it in a transaction would change what it does today; each needs a look. */
export type Trait =
  /** Throws after it has written: what was written so far is kept today, a transaction takes it back. */
  | "throws"
  /** Catches errors around queries: PostgreSQL ends the whole transaction at the first error. */
  | "catches"
  /** Tells others (events), or starts something that goes on by itself: they would run before the commit. */
  | "tells" | "starts"
  /** Runs a command, or writes files: the write lock is held meanwhile, and a rollback does not undo them. */
  | "outside"
  /** Calls something this script cannot see into (a function handed in, an extension point). */
  | "unseen";
export type Unit = { file: string; line: number; name: string; kind: "read-write" | "write-write"; whole: boolean; traits: Trait[] };
export type CallbackSite = { file: string; line: number; via: string };
export type Report = { units: Unit[]; callbacks: CallbackSite[]; early: { file: string; line: number }[] };

type Fn = ts.FunctionLikeDeclaration | ts.SourceFile;
type Step =
  | { k: "read"; at: ts.Node } | { k: "write"; at: ts.Node } | { k: "throw"; at: ts.Node } | { k: "await"; at: ts.Node }
  /** The steps of a `try` with a `catch`: what is thrown there goes no further. */
  | { k: "try"; inner: Step[]; at: ts.Node }
  | { k: "branch"; arms: { steps: Step[]; leaves: boolean }[]; at: ts.Node }
  | { k: "trait"; trait: Trait; at: ts.Node }
  | { k: "call"; to: Fn; at: ts.Node; inline?: boolean }
  | { k: "tx"; to: Fn | null; at: ts.Node };
type Sum = { r: boolean; w: boolean; rw: boolean; ww: boolean; h: boolean; wh: boolean; traits: Set<Trait> };

const DB = "src/core/db.ts";
const READS = new Set(["all", "one", "iterate", "sqliteAll", "sqliteOne"]);
const WRITES = new Set(["run", "exec", "sqliteRun", "sqliteExec", "setKv"]);
const TX = new Set(["tx", "withinTx"]);
const WRITING = /^\W*(insert|update|delete|replace|create|drop|alter)\b/i;
const LOOPS = new Set(["map", "flatMap", "forEach", "filter", "some", "every", "find", "findIndex", "findLast", "sort", "toSorted", "reduce"]);
/** What is handed to these runs later, by itself. */
const LATER = new Set(["setInterval", "setTimeout", "setImmediate", "queueMicrotask", "nextTick", "on", "once", "then", "catch", "finally", "addEventListener", "addListener"]);
const FILES = /^(write|append|mkdir|rm|unlink|rename|copy|cp|symlink|truncate|chmod|utimes)/;

const hasBody = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isFunctionLike(n) && !!(n as ts.FunctionLikeDeclaration).body;
const isAsync = (f: Fn) => !ts.isSourceFile(f) && !!ts.canHaveModifiers(f) && !!ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
/** Whether a function runs the one it is given, or only keeps it (`registerAskHandler`). Handed on, it is taken to be run. */
function calls(fn: ts.FunctionLikeDeclaration, index: number) {
  const p = fn.parameters[index]?.name;
  if (!p || !ts.isIdentifier(p)) return true;
  let run = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(bare(n.expression)) && (bare(n.expression) as ts.Identifier).text === p.text) run = true;
      const how = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : "";
      if (!["set", "add", "push"].includes(how) && n.arguments.some((a) => { const x = bare(a); return ts.isIdentifier(x) && x.text === p.text; })) run = true;
    }
    if (!run) ts.forEachChild(n, visit);
  };
  visit(fn.body!);
  return run;
}
/** Nothing after this statement runs once it has. */
const leaves = (n: ts.Node): boolean => ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isBreakOrContinueStatement(n) || (ts.isBlock(n) && !!n.statements.length && leaves(n.statements.at(-1)!));
const apart = (f: Fn) => !ts.isSourceFile(f) && ts.getLeadingCommentRanges(f.getSourceFile().text, f.getFullStart())?.some((c) => /@apart\s+\S/.test(f.getSourceFile().text.slice(c.pos, c.end))) === true;
const bare = (n: ts.Node): ts.Node => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) ? bare(n.expression) : n);

export function analyze(program: ts.Program, root: string): Report {
  const check = program.getTypeChecker();
  const fileOf = (n: ts.Node) => relative(root, n.getSourceFile().fileName).replace(/\\/g, "/");
  const lineOf = (n: ts.Node) => n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const mine = (file: string) => file.startsWith("src/") && file !== DB && !file.startsWith("src/kernel/db/") && !/\.d\.ts$/.test(file);

  // ---- what a call calls ---------------------------------------------------------------------------

  const symbolOf = (e: ts.Expression) => {
    const s = check.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e);
    return s && s.flags & ts.SymbolFlags.Alias ? check.getAliasedSymbol(s) : s;
  };
  const functionOf = (d: ts.Declaration | undefined): ts.FunctionLikeDeclaration | null => {
    if (!d) return null;
    if (hasBody(d)) return d;
    if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer) {
      const v = bare(d.initializer);
      if (hasBody(v)) return v;
    }
    return null;
  };
  /** The declaration behind an expression that is called: through imports, constants and `(await import(…)).name`. */
  const callee = (e: ts.Expression): { decl: ts.Declaration | null; name: string; fn: ts.FunctionLikeDeclaration | null } => {
    const inner = bare(e) as ts.Expression;
    if (hasBody(inner)) return { decl: inner, name: "", fn: inner };
    const s = symbolOf(inner), name = s?.name ?? (ts.isPropertyAccessExpression(inner) ? inner.name.text : inner.getText().slice(0, 30));
    for (const d of s?.declarations ?? []) { const fn = functionOf(d); if (fn) return { decl: d, name, fn }; }
    const d = s?.valueDeclaration ?? s?.declarations?.[0];
    if (d && !ts.isBindingElement(d) && !ts.isVariableDeclaration(d)) return { decl: d, name, fn: null };
    const signature = check.getNonNullableType(check.getTypeAtLocation(inner)).getCallSignatures()[0]?.declaration;
    const found = signature && !ts.isJSDocSignature(signature) ? check.getSymbolAtLocation((signature as ts.FunctionLikeDeclaration).name ?? signature)?.declarations?.map(functionOf).find(Boolean) ?? functionOf(signature) : null;
    return { decl: signature && !ts.isJSDocSignature(signature) ? signature : d ?? null, name: found?.name?.getText() ?? name, fn: found ?? null };
  };

  // ---- the steps of every function -------------------------------------------------------------------

  const steps = new Map<Fn, Step[]>();
  const called = new Map<Fn, number>();
  const later = new Set<Fn>();
  const via = new Map<Fn, string>();
  const call = (to: Fn, at: ts.Node, inline = false): Step => { called.set(to, (called.get(to) ?? 0) + 1); return { k: "call", to, at, inline }; };

  const collect = (f: Fn) => {
    const own: Step[] = [];
    steps.set(f, own);
    const visit = (n: ts.Node): void => {
      if (n !== f && ts.isFunctionLike(n)) { if (hasBody(n)) collect(n); return; }
      if (ts.isTryStatement(n) && n.catchClause) {
        const from = own.length;
        visit(n.tryBlock);
        // One that awaits is left in place: its stretches are told apart like any others.
        if (own.slice(from).every((s) => s.k !== "await")) own.push({ k: "try", inner: own.splice(from), at: n });
        else own.splice(from, 0, { k: "trait", trait: "catches", at: n });
        visit(n.catchClause);
        if (n.finallyBlock) visit(n.finallyBlock);
        return;
      }
      if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
        visit(ts.isIfStatement(n) ? n.expression : n.condition);
        const from = own.length, then = ts.isIfStatement(n) ? n.thenStatement : n.whenTrue, other = ts.isIfStatement(n) ? n.elseStatement : n.whenFalse;
        visit(then);
        const middle = own.length;
        if (other) visit(other);
        if (own.length === from || own.slice(from).some((s) => s.k === "await")) return;
        const arms = [{ steps: own.slice(from, middle), leaves: leaves(then) }, { steps: own.slice(middle), leaves: !!other && leaves(other) }];
        own.length = from;
        return void own.push({ k: "branch", arms, at: n });
      }
      ts.forEachChild(n, visit);
      if (ts.isThrowStatement(n)) own.push({ k: "throw", at: n });
      else if (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier)) own.push({ k: "await", at: n });
      else if (ts.isCallExpression(n)) onCall(n, own);
      else if (ts.isNewExpression(n)) {
        const d = symbolOf(n.expression)?.valueDeclaration;
        const ctor = d && ts.isClassDeclaration(d) ? d.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body) : undefined;
        if (ctor && mine(fileOf(ctor))) own.push(call(ctor, n));
      }
    };
    if (ts.isSourceFile(f)) f.statements.forEach(visit); else ts.forEachChild(f, visit);
  };

  const onCall = (n: ts.CallExpression, own: Step[]) => {
    if (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.kind === ts.SyntaxKind.SuperKeyword) return;
    const { decl, name, fn } = callee(n.expression);
    const file = decl ? fileOf(decl) : "";
    const inline = n.arguments.map(bare).filter(hasBody);
    if (file === DB) {
      if (TX.has(name)) {
        const given = n.arguments[1] && (inline[0] ?? callee(n.arguments[1]).fn);
        if (given) called.set(given, (called.get(given) ?? 0) + 1);
        return void own.push({ k: "tx", to: given ?? null, at: n });
      }
      const onStatement = !!decl && ts.isMethodSignature(decl);
      const text = onStatement ? "" : n.arguments.slice(1).find((a) => ts.isStringLiteralLike(a) || ts.isTemplateExpression(a))?.getText().slice(1, 80) ?? "";
      if (onStatement ? name === "run" : WRITES.has(name) || (READS.has(name) && WRITING.test(text))) own.push({ k: "write", at: n });
      else if (onStatement ? ["all", "get", "iterate"].includes(name) : READS.has(name)) own.push({ k: "read", at: n });
      return;
    }
    const how = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : name;
    for (const f of inline) {
      via.set(f, how);
      if (LATER.has(how)) { later.add(f); own.push({ k: "trait", trait: "starts", at: n }); }
      else if (fn && !calls(fn, n.arguments.findIndex((a) => bare(a) === f))) later.add(f);
      else own.push(call(f, n, true));
    }
    if (how === "emit") return void own.push({ k: "trait", trait: "tells", at: n });
    if (fn && mine(file)) {
      if (file === "src/core/git.ts") own.push({ k: "trait", trait: "outside", at: n });
      if (!isAsync(fn)) return void own.push(call(fn, n));
      // Awaited, it ends the stretch (visited before the await around it); left alone, it goes on by itself.
      let up: ts.Node = n.parent;
      while (ts.isParenthesizedExpression(up) || ts.isPropertyAccessExpression(up) || ts.isCallExpression(up)) up = up.parent;
      if (!ts.isAwaitExpression(up) && !ts.isReturnStatement(up) && !ts.isArrowFunction(up)) own.push({ k: "trait", trait: "starts", at: n });
      called.set(fn, (called.get(fn) ?? 0) + 1);
      return void own.push({ k: "await", at: n });
    }
    if (/child_process/.test(file) || (/\/fs(\/promises)?\.d\.ts$/.test(file) && FILES.test(name))) own.push({ k: "trait", trait: "outside", at: n });
    else if (decl && mine(file) && !inline.length) own.push({ k: "trait", trait: "unseen", at: n });
  };

  for (const source of program.getSourceFiles()) if (mine(fileOf(source))) collect(source);

  // ---- putting them together -------------------------------------------------------------------------

  const none = (): Sum => ({ r: false, w: false, rw: false, ww: false, h: false, wh: false, traits: new Set() });
  const join2 = (a: Sum, b: Sum): Sum => ({
    r: a.r || b.r, w: a.w || b.w, rw: a.rw || b.rw || (a.r && b.w), ww: a.ww || b.ww || (a.w && b.w), h: a.h || b.h, wh: a.wh || b.wh || (a.w && b.h),
    traits: b.traits.size ? new Set([...a.traits, ...b.traits]) : a.traits,
  });
  const either = (a: Sum, b: Sum): Sum => ({ r: a.r || b.r, w: a.w || b.w, rw: a.rw || b.rw, ww: a.ww || b.ww, h: a.h || b.h, wh: a.wh || b.wh, traits: b.traits.size ? new Set([...a.traits, ...b.traits]) : a.traits });
  /** Steps one after another: `on` is what has happened by the end of them, `left` by the time a branch went out early. */
  const walk = (list: Step[], start: Sum): { on: Sum | null; left: Sum | null } => {
    let on: Sum | null = start, left: Sum | null = null;
    for (const s of list) {
      if (!on) break;
      if (s.k !== "branch") { on = join2(on, one(s)); continue; }
      let next: Sum | null = null;
      for (const arm of s.arms) {
        const went = walk(arm.steps, on);
        for (const out of [went.left, arm.leaves ? went.on : null]) if (out) left = left ? either(left, out) : out;
        if (!arm.leaves && went.on) next = next ? either(next, went.on) : went.on;
      }
      on = next;
    }
    return { on, left };
  };
  const sumAll = (list: Step[]): Sum => { const { on, left } = walk(list, none()); return on && left ? either(on, left) : on ?? left ?? none(); };
  const known = new Map<Fn, Sum>();
  const sumOf = (f: Fn): Sum => {
    const have = known.get(f);
    if (have) return have;
    if (apart(f)) { known.set(f, none()); return known.get(f)!; }
    known.set(f, none());
    const sum = sumAll(steps.get(f) ?? []);
    known.set(f, sum);
    return sum;
  };
  const LOOPED = (s: Step) => { for (let p = s.at.parent; p && !ts.isFunctionLike(p); p = p.parent) if (ts.isIterationStatement(p, false)) return true; return false; };
  const one = (s: Step): Sum => {
    if (s.k === "read") return { ...none(), r: true };
    if (s.k === "write") return { ...none(), w: true, ww: LOOPED(s) };
    if (s.k === "throw") return { ...none(), h: true };
    if (s.k === "try") {
      const t = sumAll(s.inner);
      return { ...t, h: false, wh: false, traits: t.r || t.w ? new Set([...t.traits, "catches"]) : t.traits };
    }
    if (s.k === "trait") return { ...none(), traits: new Set([s.trait]) };
    if (s.k === "await") return none();
    if (s.k === "branch") return sumAll([s]);
    if (s.k === "tx") { const t = s.to ? sumOf(s.to) : { ...none(), w: true }; return { ...none(), w: t.w, h: t.h, wh: false, traits: t.traits }; }
    const t = sumOf(s.to);
    return s.inline && LOOPS.has(via.get(s.to) ?? "") ? { ...t, rw: t.rw, ww: t.ww || t.w } : t;
  };

  // ---- the units: from everything that starts on its own ----------------------------------------------

  const units = new Map<string, Unit>();
  const seen = new Set<Fn>();
  const nameOf = (f: Fn): string => {
    if (ts.isSourceFile(f)) return "（模块顶层）";
    const n = (f as { name?: ts.Node }).name;
    if (n) return n.getText();
    const p = f.parent;
    if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) return p.name.getText();
    return via.has(f) ? `${via.get(f)}(…)` : "（匿名）";
  };
  const from = (f: Fn) => {
    if (seen.has(f) || apart(f)) return;
    seen.add(f);
    let stretch: Step[] = [];
    const whole = !(steps.get(f) ?? []).some((s) => s.k === "await") && !isAsync(f) && !ts.isSourceFile(f);
    const close = () => {
      const here = stretch;
      stretch = [];
      const sum = sumAll(here);
      if (!sum.rw && !sum.ww) return;
      const flat = (list: Step[]): Step[] => list.flatMap((s) => (s.k === "branch" ? s.arms.flatMap((a) => flat(a.steps)) : s.k === "try" ? flat(s.inner) : [s]));
      const parts = flat(here).filter((s) => { const x = one(s); return x.r || x.w; });
      const only = parts[0];
      if (parts.length === 1 && only.k === "call") return from(only.to);
      const at = parts[0].at, file = fileOf(at), line = whole ? lineOf(f) : lineOf(at);
      const traits: Trait[] = [...sum.traits, ...(sum.wh ? ["throws" as const] : [])];
      units.set(`${file}:${line}:${nameOf(f)}`, { file, line, name: nameOf(f), kind: sum.rw ? "read-write" : "write-write", whole, traits: [...new Set(traits)].sort() });
    };
    for (const s of steps.get(f) ?? []) if (s.k === "await") close(); else stretch.push(s);
    close();
  };
  for (const f of steps.keys()) if (isAsync(f) || ts.isSourceFile(f) || later.has(f) || !called.get(f)) from(f);

  // ---- queries where they cannot be awaited ------------------------------------------------------------

  const callbacks: CallbackSite[] = [], early: Report["early"] = [];
  for (const [f, how] of via) if (LOOPS.has(how) && !isAsync(f)) { const s = sumOf(f); if (s.r || s.w) callbacks.push({ file: fileOf(f), line: lineOf(f), via: how }); }
  for (const f of steps.keys()) {
    if (!ts.isSourceFile(f) && !ts.isConstructorDeclaration(f) && !ts.isGetAccessor(f) && !ts.isSetAccessor(f)) continue;
    const s = sumOf(f);
    if (s.r || s.w) early.push({ file: fileOf(f), line: ts.isSourceFile(f) ? 1 : lineOf(f) });
  }
  const order = (a: { file: string; line: number }, b: { file: string; line: number }) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
  return { units: [...units.values()].sort(order), callbacks: callbacks.sort(order), early: early.sort(order) };
}

/** `src/loops/flows/…` → `loops/flows`. */
export const moduleOf = (file: string) => file.split("/").slice(1, -1).slice(0, 2).join("/") || "app";
export type Counts = { "read-write": number; "write-write": number; callbacks: number; early: number };
export function counts(r: Report): Record<string, Counts> {
  const by: Record<string, Counts> = {};
  const of = (file: string) => (by[moduleOf(file)] ??= { "read-write": 0, "write-write": 0, callbacks: 0, early: 0 });
  for (const u of r.units) of(u.file)[u.kind]++;
  for (const c of r.callbacks) of(c.file).callbacks++;
  for (const e of r.early) of(e.file).early++;
  return Object.fromEntries(Object.entries(by).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function repoProgram(root = ROOT) {
  const files = execFileSync("git", ["ls-files", "src"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".ts")).map((f) => join(root, f));
  return ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: ["node"], allowImportingTsExtensions: true, strict: true, skipLibCheck: true, noEmit: true,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = analyze(repoProgram(), ROOT), by = counts(report);
  const json = process.argv.indexOf("--json");
  if (json > 0) writeFileSync(process.argv[json + 1], JSON.stringify(report, null, 1));
  if (process.argv.includes("--update-baseline")) writeFileSync(join(ROOT, BASELINE), JSON.stringify(by, null, 1) + "\n");
  const had = JSON.parse((() => { try { return readFileSync(join(ROOT, BASELINE), "utf8"); } catch { return "{}"; } })()) as Record<string, Counts>;
  const free = report.units.filter((u) => u.whole && !u.traits.length).length;
  console.log(`先读后写 ${report.units.filter((u) => u.kind === "read-write").length} 段，连着写几次 ${report.units.filter((u) => u.kind === "write-write").length} 段；整个函数是一段、包进事务不改变行为的 ${free} 段。回调里查库 ${report.callbacks.length} 处，构造函数和模块顶层 ${report.early.length} 处。`);
  for (const [m, c] of Object.entries(by).sort((a, b) => b[1]["read-write"] - a[1]["read-write"])) console.log(`  ${m.padEnd(28)} ${Object.entries(c).map(([k, n]) => `${k} ${n}${had[m] && had[m][k as keyof Counts] !== n ? `（基线 ${had[m][k as keyof Counts]}）` : ""}`).join("  ")}`);
}
