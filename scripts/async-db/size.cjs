const g = require("./graph.cjs").load(), { ts, K, need, info, isFn, isAsync, where, nameOf, lib, promised } = g; const N = [...need].filter(f => /^src\//.test(g.rel(f.getSourceFile())));
const c = {}; const add = (k, f) => { (c[k] ??= []).push(f); };
for (const f of N) { if (!isFn(f)) { add(promised(f) ? "签名-已是异步" : "签名-要改 " + K[f.kind], f); continue; } if (isAsync(f)) add("函数-本来就异步", f); else if (promised(f)) add("函数-返回Promise没写async", f); else add("函数-要改", f); if (ts.isConstructorDeclaration(f)) add("!构造函数", f); if (ts.isAccessor(f)) add("!访问器", f); if (f.asteriskToken) add("!生成器", f); }
for (const l of lib) if (need.has(l.f) && isFn(l.f) && !isAsync(l.f) && !promised(l.f)) add("库回调 " + l.name, l.f);
const top = [...info.values()].filter(i => ts.isSourceFile(i.f) && (i.db.length || i.calls.some(x => need.has(x.to) && !promised(x.to)))); for (const t of top) add("!模块顶层", t.f);
for (const [k, v] of Object.entries(c).sort((a, b) => b[1].length - a[1].length)) console.log(String(v.length).padStart(6), k, k.startsWith("!") || /sort|reduce|replace|from/.test(k) ? v.slice(0, 6).map(where).join(" ") : "");
console.log("文件", new Set(N.map(f => g.rel(f.getSourceFile()))).size, "直接查库的调用", [...info.values()].reduce((a, i) => a + (/^src/.test(i.file) ? i.db.length : 0), 0));
const kinds = {}; for (const i of info.values()) if (/^src/.test(i.file)) for (const d of i.db) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1; console.log(JSON.stringify(kinds));
let calls = 0; for (const i of info.values()) if (/^src/.test(i.file)) for (const x of i.calls) if (need.has(x.to) && !promised(x.to)) calls++; console.log("要加等待的函数调用", calls);
// 哪些签名把范围带得最大
const spread = new Map(); const rootOf = f => { let x = f, last = null, n = 0; while (x && n++ < 200) { if (!isFn(x)) last = x; x = g.why.get(x); } return last; };
for (const f of N) { const r = rootOf(f); if (r) spread.set(r, (spread.get(r) ?? 0) + 1); }
console.log("经某个签名才进来的函数（前 25）"); for (const [r, n] of [...spread].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(String(n).padStart(6), where(r), r.getText().replace(/\s+/g, " ").slice(0, 90));
let aw = 0, awFns = new Set(); for (const f of N) if (isFn(f)) (function v(n) { if (ts.isAwaitExpression(n)) { aw++; awFns.add(f); } if (n === f || !isFn(n)) ts.forEachChild(n, v); })(f); console.log("原来就有的 await", aw, "在", awFns.size, "个函数里");
