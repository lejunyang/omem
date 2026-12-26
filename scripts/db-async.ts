import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * 查库都是异步的（docs/v2/kernel/db/async-db.md）。下面几样编译器不报，会悄悄出错，由这里拦：
 *
 * - 没人等：一句话的值是 promise，没有 await，也没有接失败。
 * - 当成结果：还没等到的东西拿来比较、当条件、取字段、展开、拼进文字；测试里 `expect(promise)` 没写 resolves / rejects。
 * - 回调没人等：异步函数交给不等它、又要用它结果的回调（filter、some、sort、replace…）。
 * - 没占一轮：不等它做完的、定时器和事件叫起来的，会写库却没有自己的一轮（dbTurn / dbAfter / dbEvent / dbLater / dbStart）。
 * - 没和设它的那一轮分开：定时器和事件叫起来的，占了一轮，用的却是 dbTurn / dbLater / dbStart。
 *
 * `pnpm run typecheck` 会跑它。单独跑：`node scripts/db-async.ts [src 或 test 下的目录…]`，有问题时退出码 1。
 * 看过确实没事的，在那一行或上一行写 `// db-async: 原因`。
 */
const { SyntaxKind: K, TypeFlags } = ts;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = /^src\/(?:core\/db|kernel\/db\/(?:turn|threads|sync))\.ts$/;
/** 下面都是数据库自己的，不经入口。 */
const OWN = /^src\/kernel\/db\/(?:turn|threads|sync|thread-|reader|sql-driver)/;
const TURNS = new Set(["dbTurn", "dbTurnAtFirstQuery", "dbStart", "dbLater", "dbAfter", "dbEvent", "oneAtATime", "inBackground"]);
/** 和设它的那一轮分开的。定时器和事件到的时候，那一轮可能读完了还没写回，`dbTurn` 会算成它的一部分，插在中间。 */
const APART = new Set(["dbAfter", "dbEvent", "oneAtATime", "inBackground", "apart"]);
const WRITES = new Set(["run", "exec", "tx", "withinTx", "setKv", "sqliteExec"]);
const TIMERS = /^(?:setTimeout|setInterval|setImmediate|queueMicrotask|nextTick)$/;
const EVENTS = /^(?:on|once|addListener|prependListener|addEventListener)$/;
/** `ws.onmessage = …` */
const HANDLER = /^on[a-z]+$/;
const CHAIN = /^(?:then|catch|finally)$/;

export type Finding = { kind: string; at: string; text: string };

export function checkDbAsync(program: ts.Program, root = ROOT, only = /^(?:src|plugins|test)\//): Finding[] {
  const checker = program.getTypeChecker(), found: Finding[] = [], base = root.replace(/\\/g, "/") + "/";
  const path = (n: ts.Node) => n.getSourceFile().fileName.replace(base, "");
  const parts = (t: ts.Type) => (t.isUnion() ? t.types : [t]);
  const isPromise = (t: ts.Type) => /^Promise(?:Like)?$/.test(t.getSymbol()?.name ?? "");
  const maybe = (t: ts.Type) => parts(t).some(isPromise);
  const always = (t: ts.Type) => parts(t).every(isPromise);
  const nothing = TypeFlags.Null | TypeFlags.Undefined;
  /** “值或者 promise”；promise 或者没有，是在看做没做着。 */
  const mixed = (t: ts.Type) => maybe(t) && parts(t).some((x) => !isPromise(x) && !(x.flags & nothing));
  const nameOf = (e: ts.Expression) => (ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : "");
  const isFn = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(n) || ts.isFunctionExpression(n);

  // ---- 会不会写库，而且不在自己的一轮里
  const memos = [new Map<ts.Node, boolean>(), new Map<ts.Node, boolean>()];
  const target = (call: ts.CallExpression) => {
    const d = checker.getResolvedSignature(call)?.declaration;
    return d && ts.isFunctionLike(d) ? (d as ts.FunctionLikeDeclaration) : undefined;
  };
  /** `later`：定时器和事件叫起来的，占了一轮还不够，要和设它的那一轮分开。 */
  function writesBare(fn: ts.Node, later = false, depth = 0): boolean {
    const memo = memos[+later], known = memo.get(fn);
    if (known !== undefined) return known;
    if (depth > 14) return false;
    memo.set(fn, false);
    let yes = false;
    const visit = (n: ts.Node): void => {
      if (yes) return;
      if (ts.isCallExpression(n)) {
        const name = nameOf(n.expression), d = target(n);
        if ((later ? APART : TURNS).has(name)) return;
        // Given by its name: `dbTurn(work)`.
        if (TURNS.has(name) && n.arguments.some((arg) => !isFn(arg) && bare(arg, later))) yes = true;
        if (d && ENTRY.test(path(d))) { if (WRITES.has(name)) yes = true; }
        else if (d && /^src\//.test(path(d)) && (d as { body?: ts.Node }).body) yes = writesBare(d, later, depth + 1);
        if (yes) return;
      }
      ts.forEachChild(n, visit);
    };
    visit((fn as { body?: ts.Node }).body ?? fn);
    memo.set(fn, yes);
    return yes;
  }
  const bare = (e: ts.Expression, later = false): boolean => {
    if (isFn(e)) return writesBare(e, later);
    const d = checker.getTypeAtLocation(e).getCallSignatures()[0]?.declaration;
    return !!d && /^src\//.test(path(d)) && !!(d as { body?: ts.Node }).body && writesBare(d, later);
  };

  for (const file of program.getSourceFiles()) {
    const name = path(file);
    if (file.isDeclarationFile || !only.test(name) || OWN.test(name)) continue;
    const lines = file.text.split("\n"), test = name.startsWith("test/");
    const say = (kind: string, n: ts.Node) => {
      const { line } = file.getLineAndCharacterOfPosition(n.getStart(file));
      if (/\/\/ db-async:/.test(lines[line]) || /\/\/ db-async:/.test(lines[line - 1] ?? "")) return;
      found.push({ kind, at: `${name}:${line + 1}`, text: n.getText(file).replace(/\s+/g, " ").slice(0, 120) });
    };
    const used = (e: ts.Expression, whole: ts.Node, strict = false): void => {
      if (ts.isAwaitExpression(e)) return;
      if (ts.isParenthesizedExpression(e)) return used(e.expression, whole, strict);
      // Its left side is looked at by itself.
      if (ts.isBinaryExpression(e) && [K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(e.operatorToken.kind)) return used(e.right, whole, strict);
      const t = checker.getTypeAtLocation(e);
      if (strict ? maybe(t) : always(t) || mixed(t)) say("当成结果", whole);
    };
    const later = (fn: ts.Expression, whole: ts.Node) => { if (bare(fn, true)) say(bare(fn) ? "没占一轮" : "没和设它的那一轮分开", whole); };
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      // ---- 当成结果
      if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        if (op >= K.LessThanToken && op <= K.ExclamationEqualsEqualsToken || op === K.PlusToken) {
          const versus = (a: ts.Expression, b: ts.Expression) => { if (!(checker.getTypeAtLocation(b).flags & nothing) && !maybe(checker.getTypeAtLocation(b))) used(a, n, true); };
          versus(n.left, n.right); versus(n.right, n.left);
        } else if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) used(n.left, n);
        else if (!test && op === K.EqualsToken && ts.isPropertyAccessExpression(n.left) && HANDLER.test(n.left.name.text)) later(n.right, n);
      } else if (ts.isIfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) used(n.expression, n.expression);
      else if (ts.isConditionalExpression(n)) used(n.condition, n);
      else if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) used(n.operand, n);
      else if (ts.isTemplateSpan(n)) used(n.expression, n.expression, true);
      else if (ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) used(n.expression, n, true);
      else if (ts.isForOfStatement(n) && !n.awaitModifier) used(n.expression, n.expression, true);
      else if (ts.isPropertyAccessExpression(n) && !CHAIN.test(n.name.text)) used(n.expression, n, true);
      if (!ts.isCallExpression(n)) return;
      const called = nameOf(n.expression);
      if (test && called === "expect" && n.arguments[0]) {
        const after = ts.isPropertyAccessExpression(n.parent) ? n.parent.name.text : "";
        if (maybe(checker.getTypeAtLocation(n.arguments[0])) && !/^(?:resolves|rejects)$/.test(after) && !/toBeInstanceOf\(Promise\)/.test(n.parent.parent?.getText(file) ?? "")) say("当成结果", n);
      }
      // ---- 回调没人等：声明在库里、要用返回值，却不认 promise 的
      const signature = checker.getResolvedSignature(n), outside = signature?.declaration && !path(signature.declaration).startsWith("src/");
      if (outside) n.arguments.forEach((arg, i) => {
        const given = checker.getTypeAtLocation(arg).getCallSignatures()[0];
        if (!given || !maybe(checker.getReturnTypeOfSignature(given))) return;
        const params = signature.getParameters(), param = params[Math.min(i, params.length - 1)];
        const wants = param && parts(checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(param, n))).flatMap((t) => t.getCallSignatures());
        if (!wants?.length || !/^(?:filter|some|every|find|findIndex|findLast|findLastIndex|sort|toSorted|replace|replaceAll|flatMap|reduce|forEach)$/.test(called)) return;
        if (!wants.some((s) => maybe(checker.getReturnTypeOfSignature(s)))) say("回调没人等", arg);
      });
      // ---- 没占一轮：定时器和事件
      if (!test && outside && (TIMERS.test(called) || EVENTS.test(called)))
        for (const arg of n.arguments) later(arg, n);
      // ---- 不等它做完的
      let top: ts.Node = n;
      const chain: ts.Expression[] = [];
      for (let up = n.parent; ; up = top.parent) {
        if (ts.isParenthesizedExpression(up) || ts.isNonNullExpression(up)) top = up;
        else if (ts.isPropertyAccessExpression(up) && up.expression === top && CHAIN.test(up.name.text) && ts.isCallExpression(up.parent)) { chain.push(...up.parent.arguments); top = up.parent; }
        else if (ts.isConditionalExpression(up) && up.condition !== top || ts.isBinaryExpression(up) && up.right === top && [K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(up.operatorToken.kind)) top = up;
        else break;
      }
      if (CHAIN.test(called) && ts.isPropertyAccessExpression(n.expression)) return;
      const dropped = ts.isExpressionStatement(top.parent) || ts.isVoidExpression(top.parent);
      if (!dropped || !maybe(checker.getTypeAtLocation(n)) && n.expression.kind !== K.ImportKeyword) return;
      if (ts.isExpressionStatement(top.parent) && !chain.length) say("没人等", n);
      if (test || TURNS.has(called)) return;
      const d = target(n);
      if (d && ENTRY.test(path(d)) && WRITES.has(called) || d && /^src\//.test(path(d)) && (d as { body?: ts.Node }).body && writesBare(d) || chain.some((x) => bare(x))) say("没占一轮", n);
    };
    visit(file);
  }
  return found;
}

export function wholeProgram(root = ROOT) {
  const config = ts.getParsedCommandLineOfConfigFile(resolve(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n")); } })!;
  return ts.createProgram(config.fileNames, config.options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dirs = process.argv.slice(2);
  const found = checkDbAsync(wholeProgram(), ROOT, dirs.length ? new RegExp(`^(?:${dirs.join("|")})`) : undefined);
  for (const kind of new Set(found.map((f) => f.kind))) {
    const of = found.filter((f) => f.kind === kind);
    console.log(`${kind}：${of.length} 处`);
    for (const f of of) console.log(`  ${f.at}  ${f.text}`);
  }
  if (found.length) console.log("怎么改见 docs/v2/kernel/db/async-db.md 的“写代码时要守的”；看过确实没事的，在那一行上面写 // db-async: 原因");
  process.exitCode = found.length ? 1 : 0;
}
