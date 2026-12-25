import ts from "typescript";

export type Location = { file: string; line: number; column: number };
export type RunSite = Location & {
  caller?: string;
  kind: string;
  source: "missing" | "parent" | "user" | "dynamic";
  userId?: string;
  userIssue?: "owner" | "empty";
  parentId?: string;
  spaceId?: string;
};
export type Finding = Location & {
  type: "personal" | "personal-kind" | "personal-type" | "owner-default" | "owner-user"
    | "kernel-default" | "parameter-default" | "caller-default" | "isOwner" | "ownerOnly" | "callback" | "sql-owner" | "sql-personal";
  evidence: string;
  definition?: Location;
  migration?: boolean;
};

const compact = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);
const show = (node: ts.Node) => compact(node.getText());

function unwrap(node: ts.Expression) {
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function memberName(node: ts.PropertyName) {
  if (ts.isComputedPropertyName(node)) return ts.isStringLiteralLike(node.expression) ? node.expression.text : undefined;
  return node.text;
}

function empty(node: ts.Expression) {
  return node.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(node) ||
    (ts.isIdentifier(node) && node.text === "undefined");
}

// A later spread may overwrite earlier fields. An unrelated conditional spread
// (e.g. a deadline or trigger) has no bearing on the identity.
type Field = ts.Expression | "dynamic" | undefined;
function field(expr: ts.Expression, name: string): Field {
  const obj = unwrap(expr);
  if (ts.isConditionalExpression(obj)) {
    return field(obj.whenTrue, name) || field(obj.whenFalse, name) ? "dynamic" : undefined;
  }
  if (!ts.isObjectLiteralExpression(obj)) return "dynamic";
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    const p = obj.properties[i];
    if (ts.isSpreadAssignment(p)) {
      const value = field(p.expression, name);
      if (value) return value;
      continue;
    }
    const key = memberName(p.name);
    if (key === undefined) return "dynamic";
    if (key !== name) continue;
    if (ts.isPropertyAssignment(p)) return unwrap(p.initializer);
    return ts.isShorthandPropertyAssignment(p) ? p.name : "dynamic";
  }
}

const display = (field: Field) => field === "dynamic" ? "?" : field && show(field);

// Inspect result expressions only. Comparing a user to OWNER does not select that account.
function userIssue(expr: ts.Expression, owners: ReadonlySet<string>): RunSite["userIssue"] {
  const value = unwrap(expr);
  if (empty(value) || (ts.isStringLiteralLike(value) && !value.text.trim())) return "empty";
  if ((ts.isStringLiteralLike(value) && value.text === "owner") ||
      (ts.isIdentifier(value) && owners.has(value.text)) ||
      (ts.isPropertyAccessExpression(value) && value.name.text === "OWNER") ||
      (ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression) && value.argumentExpression.text === "OWNER")) return "owner";
  if (ts.isConditionalExpression(value)) {
    const left = userIssue(value.whenTrue, owners), right = userIssue(value.whenFalse, owners);
    return right === "owner" ? right : left ?? right;
  }
  if (ts.isBinaryExpression(value) && (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      value.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    return userIssue(value.left, owners) === "owner" ? "owner" : userIssue(value.right, owners);
  }
}

/** Only fields on the options object count. input.userId is part of the payload. */
export function runFields(arg?: ts.Expression, owners: ReadonlySet<string> = new Set(["OWNER"])): Omit<RunSite, keyof Location> {
  const obj = arg && unwrap(arg);
  if (!obj || !ts.isObjectLiteralExpression(obj)) return { kind: "?", source: "dynamic" };
  const kind = field(obj, "kind"), user = field(obj, "userId"), parent = field(obj, "parentId");
  const issue = user && user !== "dynamic" && !empty(user) ? userIssue(user, owners) : undefined;
  return {
    ...(issue && { userIssue: issue }),
    kind: !kind || kind === "dynamic" ? "?" : ts.isStringLiteralLike(kind) ? kind.text : show(kind),
    source: user === "dynamic" ? "dynamic" : user && !empty(user) ? "user"
      : parent === "dynamic" ? "dynamic" : parent && !empty(parent) ? "parent" : "missing",
    userId: display(user), parentId: display(parent), spaceId: display(field(obj, "spaceId")),
  };
}

function literalType(node: ts.StringLiteralLike): Finding["type"] | undefined {
  let value: ts.Node = node;
  while (ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent) ||
    ts.isSatisfiesExpression(value.parent) || ts.isNonNullExpression(value.parent)) value = value.parent;
  const p = value.parent;
  if (node.text === "owner") {
    if (ts.isBinaryExpression(p) && p.right === value &&
      (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return "owner-default";
    if ((ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === value) return "owner-default";
    if (ts.isPropertyAssignment(p) && p.initializer === value && /^(?:userId|user_id)$/.test(memberName(p.name) ?? "")) return "owner-user";
  }
  if (node.text !== "personal") return;
  if (ts.isLiteralTypeNode(p)) return "personal-type";
  if (ts.isPropertyAssignment(p) && memberName(p.name) === "kind") return "personal-kind";
  if (ts.isBinaryExpression(p) && /^(?:===?|!==?)$/.test(p.operatorToken.getText())) {
    const other = unwrap(p.left === value ? p.right : p.left);
    if (ts.isIdentifier(other) && other.text === "kind" ||
      ts.isPropertyAccessExpression(other) && other.name.text === "kind") return "personal-kind";
  }
  return "personal";
}

// SQL literals are counted where written, not once per caller. Leave interpolation
// holes visible, but don't mistake SQL comments, quoted identifiers or data for keywords.
export function sqlFindings(sql: string) {
  const matches: { value: string; index: number }[] = [];
  const visible = sql.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]/g, (token, index) => {
    if (token === "'owner'" || token === "'personal'") matches.push({ value: token.slice(1, -1), index });
    return " ";
  });
  if (!/\b(?:select|from|join|where|order by|group by|values|insert|update|delete|alter|create|default|coalesce|case|when|and|or|set|in)\b|(?:=|<>)/i.test(visible)) return [];
  return matches;
}

function migration(node: ts.Node, file: string) {
  // The baseline carries the same historical defaults as the numbered migrations.
  if (file === "src/kernel/db/baseline.sql" || /^src\/kernel\/db\/migrations\/(?:\d{4}-\d{4}\/)?\d{4}(?:-\d{4})?\.ts$/.test(file)) return true;
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n)) return /^(?:migrations|[A-Z_]+_MIGRATION)$/.test(n.name.getText());
  }
  return false;
}

function target(expression: ts.Expression, names: Set<string>, checker?: ts.TypeChecker) {
  const callee = unwrap(expression);
  const name = ts.isPropertyAccessExpression(callee) ? callee.name
    : ts.isElementAccessExpression(callee) ? callee.argumentExpression : callee;
  if (!(ts.isIdentifier(name) || ts.isStringLiteralLike(name)) || !names.has(name.text)) return;
  const symbol = checker?.getSymbolAtLocation(name);
  const declaration = symbol?.declarations?.[0];
  const imported = declaration && ts.isImportSpecifier(declaration) ? declaration.propertyName?.text : undefined;
  const resolved = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker?.getAliasedSymbol(symbol) : symbol;
  const declarationNode = resolved?.valueDeclaration ?? resolved?.declarations?.[0];
  return { name: imported ?? name.text, definition: ts.getNameOfDeclaration(declarationNode) ?? declarationNode };
}

/** Stable across moves and formatting. Keep named callbacks distinct from the handler that registered them. */
function runCaller(node: ts.CallExpression) {
  for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
    if (!ts.isFunctionLike(parent)) continue;
    if (parent.name) return show(parent.name);
    const outer = parent.parent;
    if (ts.isVariableDeclaration(outer) || ts.isPropertyAssignment(outer)) return show(outer.name);
    if (ts.isCallExpression(outer)) {
      const key = outer.arguments[0];
      if (key && ts.isStringLiteralLike(key)) return `${show(outer.expression)}(${key.text})`;
    }
  }
}

export function scanImplicit(source: ts.SourceFile, file: string, checker?: ts.TypeChecker) {
  const findings: Finding[] = [], runs: RunSite[] = [];
  const names = new Set(["isOwner", "ownerOnly", "createRun"]);
  const owners = new Set(["OWNER"]);
  for (const statement of source.statements) if (ts.isImportDeclaration(statement)) {
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const spec of bindings.elements) {
      if (spec.propertyName?.text === "OWNER") owners.add(spec.name.text);
      if (spec.propertyName && names.has(spec.propertyName.text)) names.add(spec.name.text);
    }
  }
  function location(node: ts.Node, offset = 0): Location {
    const sf = node.getSourceFile();
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf) + offset);
    return { file: sf === source ? file : sf.fileName.replaceAll("\\", "/"), line: pos.line + 1, column: pos.character + 1 };
  }
  function scanCall(node: ts.CallExpression) {
    const call = target(node.expression, names, checker);
    if (call?.name === "createRun") runs.push({ ...location(node), caller: runCaller(node), ...runFields(node.arguments[1], owners) });
    if (call?.name === "isOwner" || call?.name === "ownerOnly") {
      findings.push({ ...location(node), type: call.name, evidence: show(node), definition: call.definition && location(call.definition) });
    }
    for (const arg of node.arguments) if (ts.isIdentifier(arg)) {
      const cb = target(arg, names, checker);
      if (cb?.name === "isOwner" || cb?.name === "ownerOnly") {
        findings.push({ ...location(arg), type: "callback", evidence: show(node), definition: cb.definition && location(cb.definition) });
      }
    }
  }
  // Only user bindings in parameters. "owner" is also a role or a policy mode.
  const kernel = /^src\/(?:core|kernel)\//.test(file);
  const userParameters = new Set(["user", "viewer", "userId", "user_id", "beneficiaryId", "identityId", "payerId"]);
  function scanParameter(param: ts.ParameterDeclaration | ts.BindingElement) {
    const name = ts.isBindingElement(param) && param.propertyName ? memberName(param.propertyName)
      : ts.isIdentifier(param.name) ? param.name.text : undefined;
    const value = param.initializer && unwrap(param.initializer);
    const record = (node: ts.Expression) => {
      if (userIssue(node, owners) === "owner") findings.push({ ...location(node), type: kernel ? "kernel-default" : "parameter-default", evidence: show(param) });
    };
    if (value && name && userParameters.has(name)) record(value);
    if (name === "who" && value && ts.isArrowFunction(value) && !ts.isBlock(value.body)) record(value.body);
    if (value && ts.isObjectLiteralExpression(value)) {
      for (const key of userParameters) {
        const entry = field(value, key);
        if (entry && entry !== "dynamic") record(entry);
      }
    }
    if (!ts.isIdentifier(param.name)) for (const item of param.name.elements) {
      if (ts.isBindingElement(item)) scanParameter(item);
    }
  }
  // Inspect the selected identity only. A comparison, the holder of a credential,
  // and a fallback for a legacy database row are not defaults for a new call.
  function callerId(expr: ts.Expression): boolean {
    const value = unwrap(expr);
    if (ts.isBinaryExpression(value) && (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        value.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return callerId(value.right);
    if (!ts.isPropertyAccessExpression(value) || value.name.text !== "userId") return false;
    const base = unwrap(value.expression);
    const name = ts.isPropertyAccessExpression(base) ? base.name : base;
    if (ts.isIdentifier(name) && (name.text === "ctx" || name.text === "inb")) return true;
    return !!checker?.getSymbolAtLocation(value.name)?.declarations?.some(d =>
      ts.isPropertySignature(d) && ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === "ToolContext");
  }
  function visit(node: ts.Node) {
    if (ts.isParameter(node)) scanParameter(node);
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken) && userIssue(node.right, owners) === "owner" && callerId(node.left))
      findings.push({ ...location(node), type: "caller-default", evidence: show(node) });
    if (ts.isCallExpression(node)) scanCall(node);
    if (ts.isStringLiteralLike(node)) {
      const type = literalType(node);
      if (type) findings.push({ ...location(node), type, evidence: show(node.parent) });
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const sql = ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map(s => "? " + s.literal.text).join("") : node.text;
      if (sql.includes("'owner'") || sql.includes("'personal'")) {
        // Interpolations, escapes and CRLF change offsets. Pair the quoted tokens
        // in the raw source with the decoded text, or point to the literal itself.
        const raw = [...node.getText().matchAll(/'(?:owner|personal)'/g)];
        const cooked = [...sql.matchAll(/'(?:owner|personal)'/g)];
        const aligned = raw.length === cooked.length && raw.every((m, i) => m[0] === cooked[i][0]);
        for (const { value, index } of sqlFindings(sql)) {
          const offset = aligned ? raw[cooked.findIndex(m => m.index === index)].index : 0;
          findings.push({
            ...location(node, offset), type: value === "owner" ? "sql-owner" : "sql-personal",
            evidence: compact(sql.slice(Math.max(0, index - 78), index + 60)), migration: migration(node, file),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { findings, runs };
}
