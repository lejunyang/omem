// 由事件循环回头叫的（定时器、微任务、进程和连接的事件、.then 接着做的）：以前在当前这一段做完以后才跑，所以要自己单独一轮（dbAfter），不能是起它的那一轮的一部分。
// node scripts/async-db/after.cjs [--dry]
const ts = require("typescript"), fs = require("fs"), path = require("path"), { execSync } = require("child_process"), K = ts.SyntaxKind; const dry = process.argv.includes("--dry"); let total = 0;
const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const LATER = /^(setTimeout|setInterval|setImmediate|queueMicrotask|process\.nextTick)$/;
for (const f of execSync("git ls-files src plugins", { encoding: "utf8" }).split("\n").filter(f => /\.ts$/.test(f) && !/kernel\/db\/(turn|threads|sync)\.ts|sql-driver/.test(f))) {
  const text = fs.readFileSync(f, "utf8"); if (!/\bdb(Turn|Later)\(/.test(text)) continue; const sf = ts.createSourceFile(f, text, 99, true), edits = [], names = new Set();
  const why = (n) => { // n: 一次 dbTurn / dbLater 调用；往外找到叫它的那个回调
    let fn = n.parent; while (fn && !isFn(fn) && !ts.isFunctionLike(fn)) fn = fn.parent; if (!fn || !isFn(fn)) return null; const call = fn.parent; if (!ts.isCallExpression(call) || !call.arguments.includes(fn)) return null; const callee = call.expression, name = callee.getText(sf);
    if (LATER.test(name)) return name;
    if (ts.isPropertyAccessExpression(callee)) { const what = callee.name.text, on = callee.expression.getText(sf);
      if (/^(on|once|addListener|addEventListener|prependListener)$/.test(what) && !/(^|\.)events$/.test(on) && !/(^|\.)(watches|hooks)$/.test(on)) return what + "(" + (call.arguments[0]?.getText(sf) ?? "") + ")";
      if (/^(then|catch|finally)$/.test(what)) return "." + what; }
    return null; };
  (function v(n) { ts.forEachChild(n, v); if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression) || !/^db(Turn|Later)$/.test(n.expression.text)) return; const w = why(n); if (!w) return; total++; // 叫它的不看结果：出错只记下来
    let p = n.parent; if (ts.isVoidExpression(p)) p = p.parent; const unseen = !w.startsWith(".") && (ts.isExpressionStatement(p) || isFn(p) && p.body === (ts.isVoidExpression(n.parent) ? n.parent : n)); const to = n.expression.text === "dbLater" || unseen ? "dbEvent" : "dbAfter"; names.add(to); edits.push([n.expression.getStart(sf), n.expression.end, to]); if (dry) console.log(f + ":" + (sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1), n.expression.text + "→" + to, w.slice(0, 40), "|", n.getText(sf).replace(/\s+/g, " ").slice(0, 90)); })(sf);
  if (dry || !edits.length) continue; let out = text; for (const [a, b, t] of edits.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + t + out.slice(b);
  out = out.replace(/import \{([^}]*)\} from "((?:\.\.?\/)+(?:core\/db|kernel\/db\/turn|db|turn)\.ts)";/g, (m, list, from) => { const have = list.split(",").map(x => x.trim()).filter(Boolean), body = out.replace(m, ""); if (!have.some(x => /^db(Turn|Later)$/.test(x))) return m; for (const x of names) if (!have.includes(x)) have.push(x); return `import { ${have.filter(x => !/^db(Turn|Later)$/.test(x) || new RegExp("\\b" + x + "\\b").test(body)).join(", ")} } from "${from}";`; });
  fs.writeFileSync(f, out); }
console.log(total);
