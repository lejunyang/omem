// Reuse the phase-0 judgments, never their coordinates on a different revision.
import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import ts from "typescript";
import { classifySource, type Entry, type Override } from "../owner-inventory.ts";

export const snapshot = "d31d4d100a6149edf263653266bb0912ef289655";
// First version of the review table. Its src tree is identical to the audited snapshot.
const table = "e7c0b6b4a339a265dc3c87b91431970958ae51e4:scripts/owner-inventory.ts";

type Site = { file: string; line: number; column: number };
type Candidate = { entry: Entry; key: string };
export type Review = {
  before: Site;
  status: "unchanged" | "moved" | "missing" | "ambiguous" | "protected";
  after?: Site;
  candidates?: Site[];
};

const at = ({ file, line, column }: Site) => ({ file, line, column });
const position = (e: Site) => `${e.file}:${e.line}:${e.column}`;

// Moving a handler changes the relative imports inside its authorization checks.
// Compare the target from the project root. Leave non-import strings untouched.
function reviewPrinter(file: string) {
  return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }, {
    substituteNode(_hint, node) {
      if (!ts.isStringLiteralLike(node) || !/^\.\.?\//.test(node.text)) return node;
      const call = node.parent;
      if (!call || !ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword || call.arguments[0] !== node) return node;
      return ts.factory.createStringLiteral("./" + posix.join(posix.dirname(file), node.text));
    },
  });
}

/** Compare the statement in its named function or HTTP handler. A single statement can
 * use OWNER several times in different roles, so include the token's ordinal in it. */
export function ownerSites(source: ts.SourceFile, file: string): Candidate[] {
  if (!source.text.includes("OWNER")) return [];
  const printer = reviewPrinter(file);
  const entries = classifySource(source.text, file, []);
  const result: Candidate[] = [];
  const statements = new Map<ts.Node, { text: string; count: number }>();
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === "OWNER") {
      let statement: ts.Node = node;
      while (statement.parent && !ts.isStatement(statement) && !ts.isSourceFile(statement)) {
        if (ts.isArrowFunction(statement.parent) && statement.parent.body === statement) break;
        statement = statement.parent;
      }
      let part = statements.get(statement);
      if (!part) {
        part = { text: printer.printNode(ts.EmitHint.Unspecified, statement, source), count: 0 };
        statements.set(statement, part);
      }
      const entry = entries[result.length];
      result.push({ entry, key: JSON.stringify([entry.function, part.text, part.count++]) });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

function byKey(sites: Candidate[]) {
  const groups = new Map<string, Entry[]>();
  for (const { key, entry } of sites) {
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  return groups;
}

/** If the same function occurs in several files, prefer the original file
 * when it still exists. Never choose between different reviews by line order. */
export function applyReviews(previous: Candidate[], current: Candidate[], rules: readonly Override[]) {
  const before = byKey(previous), after = byKey(current);
  const reviewed = new Map<string, Override>();
  for (const rule of rules) {
    if (!rule.line || !rule.column) throw new Error("复核表缺少位置");
    const key = position({ file: rule.file, line: rule.line, column: rule.column });
    if (reviewed.has(key)) throw new Error("重复复核 " + key);
    reviewed.set(key, rule);
  }
  const reviews: Review[] = [];
  function matchGroup(old: Entry[], found: Entry[]) {
    const decisions = old.map(e => reviewed.get(position(e)));
    if (!decisions.some(Boolean)) return;
    const first = decisions[0];
    const consistent = first && decisions.every(r => r?.category === first.category &&
      r.gateKind === first.gateKind && r.reason === first.reason);
    if (!consistent || found.length !== old.length) {
      for (const e of old) if (reviewed.has(position(e))) {
        reviews.push({ before: at(e), status: found.length ? "ambiguous" : "missing", candidates: found.map(at) });
      }
      return;
    }
    const same = new Map(old.map(e => [position(e), e]));
    const unmatched = old.filter(e => !found.some(t => position(t) === position(e)));
    for (const entry of found) {
      // All copies share the same decision. Report each old location exactly once.
      const original = same.get(position(entry)) ?? unmatched.shift()!;
      const match = { before: at(original), after: at(entry) };
      if (entry.category === "default" || entry.category === "other") {
        reviews.push({ ...match, status: "protected" });
        continue;
      }
      entry.category = first.category;
      entry.reason = `人工复核：${first.reason}`;
      if (first.gateKind) entry.gateKind = first.gateKind;
      else delete entry.gateKind;
      reviews.push({ ...match, status: position(original) === position(entry) ? "unchanged" : "moved" });
    }
  }
  for (const [key, old] of before) {
    const found = after.get(key) ?? [];
    const files = new Set(old.map(e => e.file));
    if (files.size > 1 && found.length === old.length && found.every(e => files.has(e.file))) {
      for (const file of files) matchGroup(old.filter(e => e.file === file), found.filter(e => e.file === file));
    } else matchGroup(old, found);
  }
  if (reviews.length !== rules.length) throw new Error("复核表与代码快照不一致，请核对旧位置");
  return reviews;
}

/** Read the frozen table as data. The current one gets its paths rewritten
 * during moves, and Git rename detection cannot reliably undo a file split. */
function originalReviews(text: string) {
  const source = ts.createSourceFile("inventory.ts", text, ts.ScriptTarget.Latest);
  const rows = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
    .find(d => d.name.getText(source) === "REVIEWED")?.initializer;
  if (!rows || !ts.isArrayLiteralExpression(rows)) throw new Error("找不到第 0 期的复核表");
  const rules: Override[] = [];
  for (const row of rows.elements) {
    if (!ts.isObjectLiteralExpression(row)) throw new Error("无法读取第 0 期的复核记录");
    // Each property value in this pinned blob is a quoted string or an array of number pairs.
    const values = Object.fromEntries(row.properties.filter(ts.isPropertyAssignment).map(p =>
      [p.name.getText(source), JSON.parse(p.initializer.getText(source))]));
    for (const [line, column] of values.positions) rules.push({
      file: values.file, line, column, category: values.category, gateKind: values.gateKind, reason: values.reason,
    });
  }
  return rules;
}

/** Read blobs without checking out or running historical code. */
function git(root: string, args: string[], input?: string) {
  return execFileSync("git", args, { cwd: root, input, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
}

export function historicalReviews(root: string) {
  let text: string;
  try { text = git(root, ["cat-file", "blob", table]).toString(); }
  catch { throw new Error("读不到第 0 期的 Git 历史。补全仓库历史后重试，或用 --implicit-only 只查当前代码。"); }
  const rules = originalReviews(text);
  return { previous: frozenSites(root, snapshot, rules), rules };
}

export function frozenSites(root: string, revision: string, rules: readonly Override[]) {
  const files = [...new Set(rules.map(r => r.file))];
  const data = git(root, ["cat-file", "--batch"], files.map(file => `${revision}:${file}\n`).join(""));
  const previous: Candidate[] = [];
  let offset = 0;
  for (const file of files) {
    const start = data.indexOf(10, offset) + 1;
    const bytes = Number(data.toString("utf8", offset, start - 1).split(" ")[2]);
    if (!Number.isInteger(bytes)) throw new Error(`读不到 ${revision} 的 ${file}，请补全 Git 历史或使用 --implicit-only`);
    const text = data.toString("utf8", start, start + bytes);
    previous.push(...ownerSites(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), file));
    offset = start + bytes + 1;
  }
  return previous;
}
