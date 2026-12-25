// 一件事开始的地方：交给库的回调（定时器、事件、路由）、不等结果就启动的调用、并排启动的回调。它们会写库的，要自己拿“这一轮”。
module.exports = function starts(g, u) { const { ts, K, need, info, isFn, isAsync, fnOf, promised, lib, rel, LOOP, unparen } = g; const out = [];
  const up = n => { let p = n.parent, c = n; while (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || (ts.isConditionalExpression(p) && p.condition !== c) || (ts.isBinaryExpression(p) && [K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken, K.CommaToken].includes(p.operatorToken.kind) && p.right === c)) { c = p; p = p.parent; } return p; };
  // 原来就异步的调用，有没有人当场等它
  const waited = n => { const p = up(n); if (ts.isAwaitExpression(p) || ts.isReturnStatement(p) || ts.isYieldExpression(p)) return true; if (ts.isArrowFunction(p)) return true; if (ts.isPropertyAccessExpression(p) && /^(then|catch|finally)$/.test(p.name.text) && ts.isCallExpression(p.parent)) return waited(p.parent); return false; };
  for (const i of info.values()) for (const c of i.calls) if (need.has(c.to) && promised(c.to)) { if (!waited(c.n)) out.push({ kind: "start", n: c.n, to: c.to, in: i.f, w: u.writes.has(c.to) }); }
  for (const f of new Set([...need, ...u.writes])) if (isFn(f) && isAsync(f)) { let p = f; while (ts.isParenthesizedExpression(p.parent)) p = p.parent; if (ts.isCallExpression(p.parent) && p.parent.expression === p && !waited(p.parent)) out.push({ kind: "left now", n: p.parent, to: f, in: fnOf(p.parent), w: u.writes.has(f) }); }
  // 原样转手的（withTrigger(…, () => f())）没人等：里面那段自己拿一轮
  for (const p of g.pass) if (!waited(p.call) && u.writes.has(p.f) && isFn(p.f) && (isAsync(p.f) || promised(p.f) || (info.get(p.f)?.calls ?? []).some(c => promised(c.to)))) out.push({ kind: "left pass", n: p.f, to: p.f, in: fnOf(p.call), w: true });
  for (const i of info.values()) for (const c of i.calls) if (need.has(c.to) && !promised(c.to) && !need.has(i.f)) out.push({ kind: "from-sync", n: c.n, to: c.to, in: i.f, w: u.writes.has(c.to) });
  // 只调本来就异步的函数：里面有当场等的才算（没等的那些自己就是一次启动）
  const waitsInside = f => !isFn(f) || (info.get(f)?.calls ?? []).some(c => u.writes.has(c.to) && waited(c.n));
  for (const l of lib) if (need.has(l.f) || (u.writes.has(l.f) && waitsInside(l.f))) { const nm = l.name; if (LOOP.test(nm)) { if (isFn(l.f) && (isAsync(l.f) || promised(l.f))) out.push({ kind: "side by side", n: l.n, to: l.f, in: fnOf(l.call), w: u.writes.has(l.f) }); } else if (/^(then|catch|finally)$/.test(nm)) { if (!waited(l.call)) out.push({ kind: "left " + nm, n: l.n, to: l.f, in: fnOf(l.call), w: u.writes.has(l.f) }); } else out.push({ kind: "lib " + nm, n: l.n, to: l.f, in: fnOf(l.call), w: u.writes.has(l.f) }); }
  return out; };
if (require.main === module) { const g = require("./graph.cjs").load(), u = require("./units.cjs")(g), s = module.exports(g, u).filter(x => /^src\//.test(g.rel(x.n.getSourceFile()))); const c = {}; for (const x of s) { const k = x.kind + (x.w ? " 会写" : " 只读"); (c[k] ??= []).push(x); }
  for (const [k, v] of Object.entries(c).sort((a, b) => b[1].length - a[1].length)) console.log(String(v.length).padStart(5), k, "|", v.slice(0, 3).map(x => g.where(x.n)).join(" ")); }
