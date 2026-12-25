// 起了一段不等它做完的（void dbTurn(…)）：原来那段里同步的部分在往下走之前就做完了，所以后面补一句 await dbBegun()，等它头一段做完。
// 在已经转好的代码上跑，跑几遍结果一样。node scripts/async-db/begun.cjs [--dry]
const ts = require("typescript"), fs = require("fs"), { execSync } = require("child_process"), K = ts.SyntaxKind, dry = process.argv.includes("--dry");
const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n);
const isAsync = n => !!n.modifiers?.some(m => m.kind === K.AsyncKeyword); let done = 0; const sync = [];
// 当场就起的：dbTurn(…) 本身，或后面接着 .catch / .then / .finally 的
const starts = e => { while (ts.isParenthesizedExpression(e) || ts.isVoidExpression(e)) e = e.expression; while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && /^(then|catch|finally)$/.test(e.expression.name.text)) e = e.expression.expression; while (ts.isParenthesizedExpression(e)) e = e.expression; return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "dbTurn"; };
for (const f of execSync("git ls-files src plugins packages", { encoding: "utf8" }).split("\n").filter(f => /\.ts$/.test(f) && !/^src\/kernel\/db\/(turn|threads|sync)\.ts$/.test(f))) { const text = fs.readFileSync(f, "utf8"); if (!text.includes("dbTurn(")) continue; const sf = ts.createSourceFile(f, text, 99, true), edits = [];
  (function v(n) { ts.forEachChild(n, v); if (!ts.isExpressionStatement(n) || !starts(n.expression)) return;
    let fn = n.parent; while (fn && !isFn(fn)) fn = fn.parent; const at = f + ":" + (sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    if (!fn || !isAsync(fn)) { sync.push(at + " " + (fn ? (fn.name?.getText(sf) ?? (ts.isVariableDeclaration(fn.parent) || ts.isPropertyAssignment(fn.parent) ? fn.parent.name.getText(sf) : ts.isCallExpression(fn.parent) ? "→" + fn.parent.expression.getText(sf).slice(-40) : "?")) : "顶层") + " | " + n.getText(sf).replace(/\s+/g, " ").slice(0, 110)); return; }
    const p = n.parent, block = ts.isBlock(p) || ts.isSourceFile(p) || ts.isCaseClause(p) || ts.isDefaultClause(p);
    if (block && /^\s*await dbBegun\(\);/.test(text.slice(n.end, n.end + 60))) return; done++;
    if (block) edits.push([n.end, " await dbBegun();"]); else edits.push([n.getStart(sf), "{ "], [n.end, " await dbBegun(); }"]); })(sf);
  if (!edits.length) continue; let out = text; for (const [a, s] of edits.sort((a, b) => b[0] - a[0] || 0)) out = out.slice(0, a) + s + out.slice(a);
  if (!/\bdbBegun\b[^\n]*from/.test(out)) out = out.replace(/import \{([^}]*)\bdbTurn\b([^}]*)\} from/, (m, a, b) => `import {${a}dbBegun, dbTurn${b}} from`); if (!dry) fs.writeFileSync(f, out); }
console.log("补了", done, "；所在函数不是 async 的", sync.length); for (const s of sync) console.log("  " + s);
