// 哪些函数要拿“这一轮”：同一段（原来两个 await 之间）里先查后写，或者查了库又改了别人也看得到的内存。
module.exports = function units(g) { const { ts, K, need, info, isFn, isAsync, fnOf, sym, ck, rel, callers, promised, sigDecls } = g;
  const WRITE = /^(run|exec|tx|withinTx|setKv|sqliteRun|sqliteExec|stmt\.run)$/;
  const direct = d => WRITE.test(d.kind) || /^[`"']\s*(insert|update|delete|replace)\b/i.test(d.n.arguments[1]?.getText() ?? "");
  // 往下会不会写（顺着调用，也顺着“签名 → 实现”）
  const impls = new Map(); for (const i of info.values()) for (const s of i.links) (impls.get(s) ?? impls.set(s, []).get(s)).push(i.f);
  const writes = new Set([...info.values()].filter(i => i.db.some(direct)).map(i => i.f)), q = [...writes];
  while (q.length) { const f = q.pop(); for (const { i } of callers.get(f) ?? []) if (!writes.has(i.f)) { writes.add(i.f); q.push(i.f); } for (const s of info.get(f)?.links ?? []) if (!writes.has(s)) { writes.add(s); q.push(s); }
    const p = f.parent && fnOf(f); if (p && isFn(p) && !writes.has(p) && ts.isCallExpression(f.parent)) { writes.add(p); q.push(p); } }
  const MUT = /^(set|add|delete|push|splice|shift|pop|unshift|clear)$/;
  const rootOf = e => { while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && /^get$/.test(e.expression.name.text))) e = e.expression; return e; };
  const within = (n, f) => { for (let p = n; p; p = p.parent) if (p === f) return true; return false; };
  const shared = (e, f) => { const r = rootOf(e); if (r.kind === K.ThisKeyword) return "this"; if (!ts.isIdentifier(r)) return null; const d = ck.getSymbolAtLocation(r)?.valueDeclaration ?? ck.getSymbolAtLocation(r)?.declarations?.[0]; if (!d) return null;
    if (ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) return "module"; if (d.getSourceFile() !== f.getSourceFile()) return null;
    let p = d; while (p && !isFn(p)) p = p.parent; if (!p) return "module";
    if (ts.isParameter(d) && p === f) { if (r === e) return null; const t = ck.getTypeAtLocation(r), nm = t.getSymbol()?.name ?? t.aliasSymbol?.name; return nm && !/^(Array|Map|Set|Record|__type|__object|Object)$/.test(nm) ? "param " + nm : null; }
    return !within(d, f) ? "captured" : null; };
  const LATER = /^(setInterval|setTimeout|setImmediate|queueMicrotask|on|once|then|catch|finally|nextTick|addEventListener|inBackground|post|get|put|delete|patch|action)$/;
  const libOf = new Map(g.lib.map(l => [l.n, l]));
  const steps = f => { const dbAt = new Map((info.get(f)?.db ?? []).map(d => [d.n, d])), callAt = new Map((info.get(f)?.calls ?? []).map(c => [c.n, c])); const ev = [];
    (function v(n, loop) {
      if (n !== f && isFn(n)) { const l = libOf.get(n); if (l && !LATER.test(l.name)) { const inner = steps(n); for (const e of inner) ev.push({ ...e, loop: true }); } return; }
      if (ts.isForOfStatement(n) || ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isForInStatement(n)) loop = true;
      ts.forEachChild(n, c => v(c, loop));
      if (ts.isAwaitExpression(n)) ev.push({ k: "wait" });
      if (dbAt.has(n)) ev.push({ k: "db", w: direct(dbAt.get(n)), loop, tx: /^(tx|withinTx)$/.test(dbAt.get(n).kind) });
      else if (callAt.has(n) && need.has(callAt.get(n).to)) ev.push({ k: "db", w: writes.has(callAt.get(n).to), loop });
      const e = ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment ? n.left : (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) ? n.operand : ts.isDeleteExpression(n) ? n.expression : ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && MUT.test(n.expression.name.text) ? n.expression.expression : null;
      if (e) { const s = shared(e, f); if (s) ev.push({ k: "mem", what: s, text: n.getText().replace(/\s+/g, " ").slice(0, 70) }); }
    })(f.body, false); return ev; };
  const unit = f => { let db = 0, w = 0, mem = null, why = null; for (const e of steps(f)) { if (e.k === "wait") { db = 0; w = 0; mem = null; continue; } if (e.k === "db") { db += e.loop && e.w && !e.tx ? 2 : 1; if (e.w) w++; } else mem = e; if (db >= 2 && w) return { why: "db" }; if (db >= 1 && mem) why ??= { why: "mem", mem }; } return why; };
  return { writes, unit, steps, LATER, libOf, direct };
};
if (require.main === module) { const g = require("./graph.cjs").load(), u = module.exports(g); const c = {}, ex = {}; let exported = 0;
  for (const f of g.need) if (g.isFn(f) && /^src\//.test(g.rel(f.getSourceFile()))) { const r = u.unit(f); if (!r) continue; const k = r.why === "db" ? "先查后写或连着写" : "查库又改内存：" + r.mem.what.replace(/ .*/, ""); c[k] = (c[k] ?? 0) + 1; if (r.mem) (ex[k] ??= []).push(g.where(f) + " " + r.mem.what + " | " + r.mem.text); }
  console.log(JSON.stringify(c, null, 1)); for (const [k, v] of Object.entries(ex)) { console.log(k); for (let i = 0; i < v.length; i += Math.ceil(v.length / 14)) console.log("   ", v[i]); } }
