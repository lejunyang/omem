// 测试里拨表：到点的回调现在要等数据库，拨完得等它们做完。vi.advanceTimersByTime(…) → await vi.advanceTimersByTimeAsync(…)，外层函数不是 async 的加上。只改 test/ 下的。
const ts = require("typescript"), fs = require("fs"), { execSync } = require("child_process"), K = ts.SyntaxKind; const NAMES = /^(advanceTimersByTime|runAllTimers|runOnlyPendingTimers|advanceTimersToNextTimer)$/;
const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n); let total = 0;
for (const f of execSync("git ls-files test", { encoding: "utf8" }).split("\n").filter(f => /\.ts$/.test(f))) { let text = fs.readFileSync(f, "utf8"); if (!/vi\.(advance|run)/.test(text)) continue; const sf = ts.createSourceFile(f, text, 99, true), ed = [], fns = new Set(); let c = 0;
  (function v(n) { ts.forEachChild(n, v); if (!(ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.expression.getText(sf) === "vi" && NAMES.test(n.expression.name.text))) return; c++;
    let fn = n.parent; while (fn && !isFn(fn)) fn = fn.parent; if (fn && !fn.modifiers?.some(m => m.kind === K.AsyncKeyword)) fns.add(fn);
    const chained = ts.isPropertyAccessExpression(n.parent); ed.push([n.getStart(sf), chained ? "(await " : "await "], [n.expression.name.end, "Async"]); if (chained) ed.push([n.end, ")"]); })(sf);
  if (!c) continue; for (const fn of fns) { const at = ts.isMethodDeclaration(fn) ? fn.name.getStart(sf) : fn.getStart(sf); ed.push([at, "async "]); if (!ts.isCallExpression(fn.parent)) console.log("外层是", f, sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1); }
  for (const [a, s] of ed.sort((x, y) => y[0] - x[0])) text = text.slice(0, a) + s + text.slice(a); fs.writeFileSync(f, text); total += c; }
console.log(total);
