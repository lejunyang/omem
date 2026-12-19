import { identifier, word, type Token } from "./lexer.ts";
import type { TableShape } from "./rules.ts";

type Source = { table?: TableShape; each?: Token; booleans?: Set<string> };
type Scope = {
  parent?: Scope; depth: number; from: boolean;
  relations: Map<string, Source>; ctes: Map<string, Source>; output?: Source;
};
const key = (t: Token) => identifier(t).toLowerCase();
const eachColumns = new Set(["key", "value", "type", "atom", "id", "parent", "fullkey", "path"]);

/** Bind names before expression rewrites change the token list. Correlated references can
 * reach enclosing queries, but a local alias (including an opaque derived table) hides them. */
export function querySources(code: Token[], known: Map<string, TableShape>) {
  const scopes = new Map<number, Scope>(), derived = new Map<number, Source>();
  const close = new Map<number, number>(), stack: number[] = [];
  code.forEach((t, i) => {
    if (t.text === "(") stack.push(i);
    if (t.text === ")") close.set(stack.pop()!, i);
  });
  let depth = 0;
  const branch = (parent?: Scope, ctes = new Map(parent?.ctes), output?: Source): Scope =>
    ({ parent, depth, from: false, relations: new Map(), ctes, output });
  let scope = branch();
  const relation = (n: number, target: boolean) => {
    if (!code[n]) return;
    if (code[n + 1]?.text === ".") n += 2;
    const name = key(code[n]);
    let source: Source, end = n;
    if (code[n].text === "(") {
      source = {}; derived.set(n, source); end = close.get(n)!;
    } else if (!target && code[n + 1]?.text === "(") {
      source = name === "json_each" ? { each: code[n] } : {};
      end = close.get(n + 1)!;
    } else source = scope.ctes.get(name) ?? { table: known.get(name) };
    const alias = code[end + (word(code[end + 1]) === "as" ? 2 : 1)];
    scope.relations.set(alias && ["identifier", "quoted"].includes(alias.kind) ? key(alias) : name, source);
  };
  for (let i = 0; i < code.length; i++) {
    const t = code[i], w = word(t);
    if (t.text === ")") {
      depth--;
      if (depth < scope.depth && scope.parent) scope = scope.parent;
    }
    if (t.text === ";") scope = branch();
    if (depth === scope.depth && ["union", "intersect", "except"].includes(w)) scope = branch(scope.parent, scope.ctes);
    scopes.set(t.start, scope);
    if (t.text === "(") {
      depth++;
      if (["with", "select"].includes(word(code[i + 1]))) scope = branch(scope, new Map(scope.ctes), derived.get(i));
      continue;
    }
    if (depth !== scope.depth) continue;
    if (w === "with") {
      let n = i + (word(code[i + 1]) === "recursive" ? 2 : 1);
      while (n < code.length) {
        const name = key(code[n++]);
        if (code[n]?.text === "(") n = close.get(n)! + 1;
        if (word(code[n++]) !== "as") break;
        if (word(code[n]) === "not") n++;
        if (word(code[n]) === "materialized") n++;
        const source: Source = {};
        scope.ctes.set(name, source); derived.set(n, source);
        n = close.get(n)! + 1;
        if (code[n++]?.text !== ",") break;
      }
    }
    if (w === "exists" && scope.output && code[i + 1]?.text === "(") {
      const end = close.get(i + 1)!;
      const alias = code[end + (word(code[end + 1]) === "as" ? 2 : 1)];
      if (alias && ["identifier", "quoted"].includes(alias.kind)) (scope.output.booleans ??= new Set()).add(key(alias));
    }
    if (["where", "group", "order", "having", "limit", "returning", "set"].includes(w)) scope.from = false;
    if (w === "from" && word(code[i - 1]) !== "distinct" || w === "join" || scope.from && t.text === ",") {
      scope.from = true; relation(i + 1, false);
    } else if (w === "into" || w === "update" && word(code[i - 1]) !== "do" ||
      w === "on" && word(code[0]) === "create" && code.slice(0, i).some(p => word(p) === "index")) {
      relation(i + (word(code[i + 1]) === "or" ? 3 : 1), true);
    }
  }
  return (column: Token, qualifier?: Token, origin = column): Source[] => {
    const name = key(column);
    for (let s = scopes.get(origin.start); s; s = s.parent) {
      if (qualifier) {
        const source = s.relations.get(key(qualifier));
        if (source) return [source];
      } else {
        const local = [...s.relations.values()];
        const matches = local.filter(r => r.table ? name === "rowid" || r.table.columns.some(c => c.toLowerCase() === name)
          : r.each ? eachColumns.has(name) : r.booleans?.has(name));
        if (matches.length) return matches;
        if (local.some(r => !r.table && !r.each)) break;
      }
    }
    return [];
  };
}
