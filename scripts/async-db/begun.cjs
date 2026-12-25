// 起了一段不等它做完的（void dbTurn(…)）。原来那段里同步的部分在往下走之前就做完了，出错也由调用的一方接着，所以：
//   在 async 函数里：没有接 .catch 的改成 await dbStart(…)；接了 .catch 的后面补一句 await dbBegun()。
//   在别的函数里（定时器、事件）：没有接 .catch 的改成 dbLater(…)，出错只记下来，不让服务退出。
// 在已经转好的代码上跑，跑几遍结果一样。node scripts/async-db/begun.cjs [--dry]
const ts = require("typescript"), fs = require("fs"), { execSync } = require("child_process"), K = ts.SyntaxKind, dry = process.argv.includes("--dry");
const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n);
const isAsync = n => !!n.modifiers?.some(m => m.kind === K.AsyncKeyword); const did = { start: 0, begun: 0, later: 0 };
for (const f of execSync("git ls-files src plugins packages", { encoding: "utf8" }).split("\n").filter(f => /\.ts$/.test(f) && !/^src\/kernel\/db\/(turn|threads|sync)\.ts$/.test(f))) { const text = fs.readFileSync(f, "utf8"); if (!text.includes("dbTurn(")) continue; const sf = ts.createSourceFile(f, text, 99, true), edits = [], names = new Set();
  (function v(n) { ts.forEachChild(n, v); if (!(ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "dbTurn")) return;
    let q = n, caught = false, chained = false; while (ts.isPropertyAccessExpression(q.parent) && q.parent.expression === q && ts.isCallExpression(q.parent.parent)) { const w = q.parent.name.text, c = q.parent.parent; if (!/^(then|catch|finally)$/.test(w)) return; chained = true; if (w === "catch" || w === "then" && c.arguments.length > 1) caught = true; q = c; while (ts.isParenthesizedExpression(q.parent)) q = q.parent; }
    const isVoid = ts.isVoidExpression(q.parent), top = isVoid ? q.parent : q; if (!isVoid && !ts.isExpressionStatement(q.parent)) return; if (chained && !caught) return;
    let fn = top.parent; while (fn && !isFn(fn)) fn = fn.parent; const st = ts.isExpressionStatement(top.parent) ? top.parent : null, p = st?.parent, block = p && (ts.isBlock(p) || ts.isSourceFile(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)), after = st ? text.slice(st.end, st.end + 60) : "", had = /^\s*await dbBegun\(\);/.exec(after);
    if (!caught) { const go = fn && isAsync(fn) && st; if (go) { did.start++; names.add("dbStart"); edits.push([top.getStart(sf), n.expression.end, "await dbStart"]); if (had) edits.push([st.end, st.end + had[0].length, ""]); } else { did.later++; names.add("dbLater"); edits.push([top.getStart(sf), n.expression.end, "dbLater"]); } return; }
    if (!st || !fn || !isAsync(fn) || had) return; did.begun++; names.add("dbBegun");
    if (block) edits.push([st.end, st.end, " await dbBegun();"]); else edits.push([st.getStart(sf), st.getStart(sf), "{ "], [st.end, st.end, " await dbBegun(); }"]); })(sf);
  if (!edits.length) continue; let out = text; for (const [a, b, s] of edits.sort((x, y) => y[0] - x[0] || y[1] - x[1])) out = out.slice(0, a) + s + out.slice(b);
  // 引入的名字：补上新的，去掉不再用的 dbTurn / dbBegun
  out = out.replace(/import \{([^}]*)\} from "((?:\.\.?\/)+(?:core\/db|kernel\/db\/turn|db|turn)\.ts)";/, (m, list, from) => { const have = list.split(",").map(x => x.trim()).filter(Boolean), body = out.replace(m, ""); if (!have.includes("dbTurn")) return m; for (const x of names) if (!have.includes(x)) have.push(x); return `import { ${have.filter(x => !/^db(Turn|Begun)$/.test(x) || new RegExp("\\b" + x + "\\b").test(body)).join(", ")} } from "${from}";`; });
  if (!dry) fs.writeFileSync(f, out); }
console.log(did);
