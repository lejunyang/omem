export type TokenKind = "space" | "comment" | "string" | "quoted" | "number" | "parameter" | "keyword" | "identifier" | "punctuation";
export interface Token { kind: TokenKind; text: string; start: number; end: number }
export interface LexIssue { code: string; message: string; offset: number }
const keywords = new Set("select from where insert into or ignore replace values update set delete on conflict do nothing returning as and not is null in like glob collate indexed by group order having limit offset asc desc distinct create table index unique view trigger alter drop join left inner outer cross union all case when then else end primary key default check references without rowid with recursive".split(" "));

/** SQLite lexical tokens. Quoted data and comments never enter the rule matcher. */
export function tokenize(sql: string, dialect: "sqlite" | "postgres" = "sqlite"): { tokens: Token[]; issues: LexIssue[] } {
  const tokens: Token[] = [], issues: LexIssue[] = [];
  let i = 0;
  const add = (kind: TokenKind, start: number) => tokens.push({ kind, text: sql.slice(start, i), start, end: i });
  while (i < sql.length) {
    const start = i, ch = sql[i];
    if (/\s/.test(ch)) { while (i < sql.length && /\s/.test(sql[i])) i++; add("space", start); }
    else if (sql.startsWith("--", i)) { while (i < sql.length && sql[i] !== "\n") i++; add("comment", start); }
    else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2); i = end < 0 ? sql.length : end + 2;
      if (end < 0) issues.push({ code: "unterminated-comment", message: "块注释未结束", offset: start });
      add("comment", start);
    } else if ("'\"`".includes(ch) || ch === "[" && dialect === "sqlite") {
      const close = ch === "[" ? "]" : ch; i++; let closed = false;
      while (i < sql.length) {
        if (sql[i++] === close) {
          if (ch !== "[" && sql[i] === close) { i++; continue; }
          closed = true; break;
        }
      }
      if (!closed) issues.push({ code: "unterminated-quote", message: "引号未结束", offset: start });
      add(ch === "'" ? "string" : "quoted", start);
    } else if (ch === "?") {
      i++; while (i < sql.length && /\d/.test(sql[i])) i++; add("parameter", start);
    } else if (":@$".includes(ch) && /[\p{L}\p{N}_]/u.test(sql[i + 1] ?? "")) {
      i += 2; while (i < sql.length && /[\p{L}\p{N}_]/u.test(sql[i])) i++; add("parameter", start);
    } else if (/\d/.test(ch) || ch === "." && /\d/.test(sql[i + 1] ?? "")) {
      const match = /^(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(i))!;
      i += match[0].length; add("number", start);
    } else if (/[\p{L}_]/u.test(ch)) {
      i++; while (i < sql.length && /[\p{L}\p{N}_$]/u.test(sql[i])) i++;
      add(keywords.has(sql.slice(start, i).toLowerCase()) ? "keyword" : "identifier", start);
    } else {
      const op = ["->>", "->", "||", "<=", ">=", "!=", "<>", "==", "<<", ">>", "::"].find(op => sql.startsWith(op, i));
      i += op?.length ?? 1; add("punctuation", start);
    }
  }
  return { tokens, issues };
}
export const isCode = (t: Token) => t.kind !== "space" && t.kind !== "comment";
export const word = (t: Token | undefined) => t && ["identifier", "keyword"].includes(t.kind) ? t.text.toLowerCase() : "";
export const identifier = (t: Token | undefined) => !t ? "" : t.kind === "quoted" ? t.text.slice(1, -1).replaceAll('""', '"') : t.text;
export function splitStatements(sql: string): string[] {
  const result: string[] = []; let start = 0;
  const tokens = tokenize(sql).tokens;
  for (const t of tokens) if (t.kind === "punctuation" && t.text === ";") {
    const part = sql.slice(start, t.start); if (tokenize(part).tokens.some(isCode)) result.push(part); start = t.end;
  }
  const tail = sql.slice(start); if (tokenize(tail).tokens.some(isCode)) result.push(tail);
  return result;
}
/**
 * Index of the first code token after an `explain` prefix (`explain`, `explain analyze verbose`,
 * `explain (format text)`), `at` itself when there is none: the statement it describes starts there.
 */
export function afterExplain(code: Token[], at = 0): number {
  if (word(code[at]) !== "explain") return at;
  let n = at + 1;
  if (code[n]?.text === "(") {
    for (let depth = 0; n < code.length; n++) { if (code[n].text === "(") depth++; else if (code[n].text === ")" && --depth === 0) break; }
    return n + 1;
  }
  while (["analyze", "analyse", "verbose"].includes(word(code[n]))) n++;
  return n;
}
