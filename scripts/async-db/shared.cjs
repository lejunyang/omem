// 内存里共用的东西（模块级的变量、类的字段）：先看、中间新多出一次等待、再改。原来一口气做完，现在别人可能插进来。列出来逐个看。
// node scripts/async-db/shared.cjs <没转的那份目录>：那份里同一个函数的看和改之间本来就有等待的不列。
const ts = require("typescript"), fs = require("fs"), path = require("path"), { execSync } = require("child_process"), K = ts.SyntaxKind; const old = process.argv[2];
const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n);
const MUT = /^(set|delete|add|clear|push|splice|unshift|shift|pop)$/, READ = /^(get|has|size|length|includes|find|some|values|keys|entries|at)$/;
function scan(file, text) { const sf = ts.createSourceFile(file, text, 99, true), shared = new Set(), out = new Map();
  for (const s of sf.statements) if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) { const t = d.initializer?.getText(sf) ?? ""; if (!(s.declarationList.flags & ts.NodeFlags.Const) || /^new (Map|Set|WeakMap|WeakSet)|^\[\]|^\{\}/.test(t)) shared.add(d.name.text); }
  (function v(n, name) { let nm = name; if (isFn(n)) { nm = n.name?.getText(sf) ?? (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isPropertyDeclaration(n.parent) ? n.parent.name.getText(sf) : null); if (nm) nm = (name ? name + "." : "") + nm; else nm = (name ?? "") + ".λ"; if (n.body) walk(n, nm); } ts.forEachChild(n, c => v(c, nm)); })(sf, null);
  function walk(fn, name) { const ev = []; const fields = new Map(); // 局部别名：const m = maps.get(app) 之后的 m 也算共用的
    const alias = new Set(); const key = e => { while (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression; if (ts.isIdentifier(e)) return shared.has(e.text) || alias.has(e.text) ? e.text : null; if (ts.isPropertyAccessExpression(e)) { if (e.expression.kind === K.ThisKeyword) return "this." + e.name.text; const k = key(e.expression); return k ? k : null; } if (ts.isElementAccessExpression(e)) return key(e.expression); if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && /^(get|at)$/.test(e.expression.name.text)) return key(e.expression.expression); return null; };
    (function w(n) { if (n !== fn && isFn(n)) return;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) { let i = n.initializer; while (ts.isBinaryExpression(i)) i = i.left; if (!ts.isAwaitExpression(i) && key(i) && /\.get\(|\[/.test(i.getText(sf))) alias.add(n.name.text); }
      if (ts.isAwaitExpression(n) || ts.isForOfStatement(n) && n.awaitModifier) { ts.forEachChild(n, w); ev.push(["await"]); return; }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) { const k = key(n.left); w(n.right); if (k && !(ts.isIdentifier(n.left) && alias.has(n.left.text))) { if (n.operatorToken.kind !== K.EqualsToken) ev.push(["read", k]); ev.push(["write", k, n]); } else w(n.left); return; }
      if (ts.isDeleteExpression(n)) { const k = key(n.expression); if (k) ev.push(["write", k, n]); return; }
      if ((ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) && /\+\+|--/.test(n.getText(sf))) { const k = key(n.operand); if (k) { ev.push(["write", k, n]); return; } }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) { const k = key(n.expression.expression); if (k && MUT.test(n.expression.name.text)) { n.arguments.forEach(w); ev.push(["write", k, n]); return; } }
      if (ts.isIdentifier(n) && shared.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) ev.push(["read", n.text]); else if (ts.isPropertyAccessExpression(n) && n.expression.kind === K.ThisKeyword) ev.push(["read", "this." + n.name.text]); else if (ts.isIdentifier(n) && alias.has(n.text)) ev.push(["read", n.text]);
      ts.forEachChild(n, w); })(fn.body);
    const hits = new Set(); const by = new Map(); ev.forEach(([k, v, n], i) => { if (k === "await") { for (const s of by.values()) if (s.read) s.waited = true; return; } const s = by.get(v) ?? by.set(v, {}).get(v); if (k === "read") { s.read = true; } else { if (s.read && s.waited) hits.add(v + "@" + (sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)); } });
    if (hits.size) out.set(name, hits); }
  return out; }
let total = 0; for (const f of execSync("git ls-files src plugins", { encoding: "utf8" }).split("\n").filter(f => /\.ts$/.test(f) && !/kernel\/db\/(turn|threads|sync)/.test(f))) { const now = scan(f, fs.readFileSync(f, "utf8")); if (!now.size) continue; let was = new Map(); try { was = scan(f, fs.readFileSync(path.join(old, f), "utf8")); } catch {}
  for (const [name, hits] of now) { const before = new Set([...(was.get(name) ?? [])].map(x => x.split("@")[0])); const fresh = [...hits].filter(h => !before.has(h.split("@")[0])); if (fresh.length) { total++; console.log(f + " " + name + " " + fresh.join(" ")); } } }
console.log(total);
