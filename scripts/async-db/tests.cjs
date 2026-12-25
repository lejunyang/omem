// 测试里按编译错误改：假函数返回 promise、里面有 await 的函数标成 async。node scripts/async-db/tests.cjs <tsc 的输出>
const ts = require("typescript"), fs = require("fs"), K = ts.SyntaxKind; const errs = fs.readFileSync(process.argv[2], "utf8").split("\n").map(l => /^((?:test|scripts|plugins)\/[^(]+)\((\d+),(\d+)\): error (TS\d+): (.*)/.exec(l)).filter(Boolean);
const by = new Map(); for (const [, f, l, c, code, msg] of errs) (by.get(f) ?? by.set(f, []).get(f)).push({ l: +l, c: +c, code, msg });
let done = 0; const left = [];
for (const [f, list] of by) { const text = fs.readFileSync(f, "utf8"), sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true), ins = new Map();
  const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
  const at = p => { let hit = sf; (function v(n) { if (n.getStart(sf) <= p && p < n.getEnd()) { hit = n; ts.forEachChild(n, v); } })(sf); return hit; };
  const mkAsync = n => { if (n.modifiers?.some(m => m.kind === K.AsyncKeyword)) return false; const p = ts.isMethodDeclaration(n) ? n.name.getStart(sf) : n.getStart(sf); ins.set(p, { at: p, end: p, s: "async " }); return true; };
  for (const e of list) { const p = sf.getPositionOfLineAndCharacter(e.l - 1, e.c - 1); let n = at(p), ok = false;
    if (e.code === "TS1308") { while (n && !isFn(n)) n = n.parent; if (n) ok = mkAsync(n) || true; }
    else if (/^TS(2345|2353|2322)$/.test(e.code) && /Promise/.test(e.msg)) { let a = n; while (a.parent && a.parent.getStart(sf) === a.getStart(sf) && !(ts.isCallExpression(a.parent) && a.parent.arguments.includes(a))) a = a.parent;
      let c = a; while (c && !(ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression) && /^mock(ReturnValue|ReturnValueOnce|Implementation|ImplementationOnce)$/.test(c.expression.name.text))) c = isFn(c) && c !== a ? null : c.parent;
      if (c && /ReturnValue/.test(c.expression.name.text)) { const nm = c.expression.name; ins.set(nm.getStart(sf), { at: nm.getStart(sf), end: nm.getEnd(), s: nm.text.replace("Return", "Resolved") }); ok = true; }
      else { let fnode = isFn(a) ? a : null; if (!fnode && c && isFn(c.arguments[0] ?? c)) fnode = c.arguments[0]; if (!fnode && ts.isPropertyAssignment(a.parent ?? a) && isFn(a.parent.initializer)) fnode = a.parent.initializer; if (!fnode) { let q = n; while (q && !isFn(q)) q = q.parent; if (q && ts.isArrowFunction(q) && q.body.getStart(sf) <= p) fnode = q; if (!fnode && ts.isPropertyAssignment(n.parent) && isFn(n.parent.initializer)) fnode = n.parent.initializer; if (!fnode && ts.isMethodDeclaration(n.parent)) fnode = n.parent; } if (fnode) ok = mkAsync(fnode); } }
    if (ok) done++; else left.push(`${f}:${e.l} ${e.code} ${e.msg.slice(0, 150)}`); }
  let out = text; for (const x of [...ins.values()].sort((a, b) => b.at - a.at)) out = out.slice(0, x.at) + x.s + out.slice(x.end); if (out !== text) fs.writeFileSync(f, out); }
console.log("改了", done, "剩下", left.length); for (const l of left) console.log(l);
