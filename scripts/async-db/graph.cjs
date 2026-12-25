// 全仓的调用图：节点是“签名声明”（函数、接口成员、回调的类型），边是调用；实现和它要满足的签名互相连着。
// need：直接或往下要查库的签名，它们都要变成异步。
const ts = require("typescript"), path = require("path");
const K = ts.SyntaxKind;
const ENTRY = new Set(["all", "one", "run", "exec", "tx", "withinTx", "iterate", "sqliteAll", "sqliteOne", "sqliteRun", "sqliteExec", "setKv"]);
const STMT = new Set(["all", "get", "run", "iterate", "columns"]);
// 这些文件自己开连接、在别的线程或启动时跑，留着同步
const SYNC_FILES = /^(src\/core\/(db|seq|event-bus)\.ts|src\/kernel\/modules\/migrations\.ts|src\/kernel\/db\/(?!storage\.ts|stored-files\.ts)|test\/kernel\/db\/turns\.test\.ts)/;
// 分析要用改之前的类型：那时入口还是同步的
const BASE = process.env.ASYNC_BASE ?? "ae6b0dc06";
function load(opts = {}) {
  const root = process.cwd(), cfg = ts.getParsedCommandLineOfConfigFile("tsconfig.json", {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: e => { throw e; } });
  const base = root.replace(/\\/g, "/") + "/", rel = f => f.fileName.replace(base, "");
  const files = cfg.fileNames.filter(f => opts.tests ? !/\/scripts\/async-db\//.test(f) : /\/src\//.test(f.replace(base, "/"))).filter(f => !/^\/(web|chrome)\//.test(f.replace(base, "/")));
  const host = ts.createCompilerHost(cfg.options), read = host.readFile.bind(host), old = require("child_process").execFileSync("git", ["show", BASE + ":src/core/db.ts"], { encoding: "utf8", maxBuffer: 1 << 26 });
  host.readFile = f => { const p = f.replace(/\\/g, "/"); return p.endsWith("/src/core/db.ts") ? old : p.endsWith("/src/core/event-bus.ts") ? read(f).replace("async emit(name: string, ...args: unknown[]): Promise<void>", "emit(name: string, ...args: unknown[]): void").replace("await waits", "void waits") : read(f); };
  const program = ts.createProgram(files, cfg.options, host), ck = program.getTypeChecker();
  const isFn = n => !!n && ts.isFunctionLike(n) && !!n.body;
  const isSig = n => !!n && ts.isFunctionLike(n);
  const has = (f, k) => ts.canHaveModifiers(f) && !!ts.getModifiers(f)?.some(m => m.kind === k);
  const isAsync = f => isFn(f) && has(f, K.AsyncKeyword);
  const mine = n => { const r = rel(n.getSourceFile()); return /^(src|test|scripts|packages|plugins)\//.test(r); };
  const unparen = e => { while (e && (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e))) e = e.expression; return e; };
  const fnOf = n => { let p = n.parent; while (p && !isFn(p)) p = p.parent; return p ?? n.getSourceFile(); };
  const sym = e => { let s = ck.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e); if (s && s.flags & ts.SymbolFlags.Alias) s = ck.getAliasedSymbol(s); return s; };
  const sigDecls = t => { if (!t) return []; const ts_ = t.isUnionOrIntersection?.() ? t.types : [t]; const out = []; for (const x of ts_) for (const s of ck.getSignaturesOfType(x, ts.SignatureKind.Call)) if (s.declaration && isSig(s.declaration)) out.push(s.declaration); return out; };
  const info = new Map(); const get = f => { let i = info.get(f); if (!i) info.set(f, i = { f, db: [], calls: [], links: new Set(), file: rel(f.getSourceFile()) }); return i; };
  // 实现变成异步，它要满足的签名就得允许异步；反过来不用
  const nameOf = f => { const n = f.name ?? (f.parent && (ts.isVariableDeclaration(f.parent) || ts.isPropertyAssignment(f.parent) || ts.isPropertySignature(f.parent) || ts.isParameter(f.parent) || ts.isTypeAliasDeclaration(f.parent)) ? f.parent.name : null); return n ? n.getText() : "（匿名）"; };
  // 只通知、不等结果的回调：不变成异步，写库的实现自己排队（dbLater）
  const TELL = /^(emit|emitSetup|Emit|event|onEvent|onStatus|status|log|say|trace|progress|onProgress|onWait|onRetry|onIdle|onSandboxStatus|RelayActivity|onRefused|onQr|onLine|onPage|onRecord|updated)$/;
  const tells = d => !isFn(d) && !!d.type && d.type.kind === K.VoidKeyword && TELL.test(nameOf(d));
  const later = new Map(); // 放到这种位置上的实现：位置 → 实现
  const link = (impl, sig) => { if (impl === sig || !mine(impl) || !mine(sig)) return; get(impl).links.add(sig); };
  const isPromise = t => (t.isUnion() ? t.types : [t]).some(x => x.getSymbol()?.name === "Promise");
  const already = n => { try { return isPromise(ck.getTypeAtLocation(n)); } catch { return false; } };
  // 返回类型就是一个类型参数
  const bareT = d => { const t = d?.type; return !!t && ts.isTypeReferenceNode(t) && !t.typeArguments && ts.isIdentifier(t.typeName) && !!(ck.getSymbolAtLocation(t.typeName)?.flags & ts.SymbolFlags.TypeParameter); };
  // 整个对象交过去：它的函数成员 → 对方类型里的同名成员
  const seenTypes = new Set(), parts = t => (t.isUnion() ? t.types : [t]).filter(x => x.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection));
  const linkTypes = (from, to, depth) => { if (!from || !to || from === to || depth < 0) return; for (const a of parts(from)) for (const b of parts(to)) { if (a === b) continue; const key = a.id + ">" + b.id; if (seenTypes.has(key)) continue; seenTypes.add(key);
    if (ck.isArrayType(b) || ck.isTupleType(b)) { if (ck.isArrayType(a) || ck.isTupleType(a)) for (const x of ck.getTypeArguments(a)) for (const y of ck.getTypeArguments(b)) linkTypes(x, y, depth); continue; }
    if (/^(Promise|Map|ReadonlyMap)$/.test(b.getSymbol()?.name ?? "") && a.getSymbol()?.name === b.getSymbol()?.name) { ck.getTypeArguments(a).forEach((x, i) => linkTypes(x, ck.getTypeArguments(b)[i], depth)); continue; }
    for (const p of b.getProperties()) { const pd = p.declarations?.[0]; if (!pd || !mine(pd)) continue; const q = ck.getPropertyOfType(a, p.name); if (!q || q === p) continue; const tp = ck.getTypeOfSymbol(p), tq = ck.getTypeOfSymbol(q), ds = sigDecls(tp); if (ds.length) { for (const d of ds) if (mine(d)) for (const s of sigDecls(tq)) if (mine(s)) link(s, d); } else linkTypes(tq, tp, depth - 1); } } };
  const pass = []; // { call, f, from }：把回调的结果原样交出来的调用
  const news = [], lib = []; // 传给库里的回调：{ f, call, name }
  for (const sf of program.getSourceFiles()) { const r = rel(sf); if (!/^(src|test|scripts|packages|plugins)\//.test(r) || SYNC_FILES.test(r) || sf.isDeclarationFile) continue;
    (function visit(n) {
      if (isFn(n)) { get(n); if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) for (const d of (n.name && ck.getSymbolAtLocation(n.name)?.declarations) ?? []) if (d !== n && isSig(d)) link(n, d); }
      if (ts.isCallExpression(n)) { const from = get(fnOf(n)), sg = ck.getResolvedSignature(n), d = sg?.declaration, s = sym(n.expression); let kind = null;
        const df = d && rel(d.getSourceFile());
        if (df === "src/core/db.ts") { if (s && ENTRY.has(s.name) && !ts.isMethodSignature(d)) kind = s.name; else if (ts.isMethodSignature(d) && STMT.has(d.name.getText())) kind = "stmt." + d.name.getText(); }
        if (df === "src/core/event-bus.ts" && d.name?.getText() === "emit") kind = "emit";
        if (!kind && bareT(d)) for (const a of n.arguments) { const ds = isFn(a) ? [a] : ts.isIdentifier(a) ? sigDecls(ck.getTypeAtLocation(a)) : []; const want = ds.length ? sigDecls(ck.getContextualType(a)) : []; if (want.some(w => bareT(w))) for (const f of ds) if (mine(f) && !bareT(f)) pass.push({ call: n, f, from: from.f }); }
        if (kind) from.db.push({ n, kind }); else if (d && isSig(d) && mine(d)) from.calls.push({ to: d, n }); }
      // 值放到一个有函数类型的位置：实现 ↔ 签名
      if (ts.isExpression(n) && (isFn(n) || ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(n.parent.name === n && !ts.isShorthandPropertyAssignment(n.parent))) {
        const callee = ts.isCallExpression(n.parent) && n.parent.expression === n;
        if (!callee) { let impl = null; if (isFn(n)) impl = n; else { const t = ck.getTypeAtLocation(n); const ds = sigDecls(t); if (ds.length) impl = ds[0]; }
          if (impl) { const want = (() => { try { return ck.getContextualType(n); } catch { return null; } })(); const ds = sigDecls(want); for (const d of ds) { if (mine(d)) link(impl, d); if (tells(d)) later.set(n, impl); } 
            if (ts.isNewExpression(n.parent) && n.parent.arguments?.includes(n) && ds.length && ds.every(d => !mine(d))) news.push({ f: impl, n });
            if (ts.isCallExpression(n.parent) && n.parent.arguments.includes(n) && ds.length && ds.every(d => !mine(d) || rel(d.getSourceFile()) === "src/core/event-bus.ts")) lib.push({ f: impl, n, call: n.parent, name: ts.isPropertyAccessExpression(n.parent.expression) ? n.parent.expression.name.text : n.parent.expression.getText().slice(0, 30) }); } } }
      if ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isCallExpression(n) || ts.isAwaitExpression(n) || (ts.isObjectLiteralExpression(n) && n.properties.some(p => !ts.isPropertyAssignment(p))) || ts.isArrayLiteralExpression(n)) && ts.isExpression(n) && !(ts.isPropertyAccessExpression(n.parent)) && !((ts.isCallExpression(n.parent) || ts.isNewExpression(n.parent)) && n.parent.expression === n)) { let want = null; try { want = ck.getContextualType(n); } catch {} if (want) linkTypes(ck.getTypeAtLocation(n), want, 3); }
      if (ts.isShorthandPropertyAssignment(n)) { const v = ck.getShorthandAssignmentValueSymbol(n), t = v && ck.getTypeOfSymbolAtLocation(v, n), ds = sigDecls(t); const obj = n.parent, ct = ck.getContextualType(obj), p = ct && ck.getPropertyOfType(ct, n.name.text); if (ds.length && p) for (const d of sigDecls(ck.getTypeOfSymbolAtLocation(p, n))) { link(ds[0], d); if (tells(d)) later.set(n, ds[0]); } }
      if ((ts.isMethodDeclaration(n) && ts.isObjectLiteralExpression(n.parent))) { const ct = ck.getContextualType(n.parent), p = ct && ck.getPropertyOfType(ct, n.name.getText()); if (p) for (const d of sigDecls(ck.getTypeOfSymbolAtLocation(p, n))) { link(n, d); if (tells(d)) later.set(n, n); } }
      // 有类型标注的变量、返回值里整个对象换类型：结构赋值，成员对成员
      if (ts.isClassLike(n)) for (const h of n.heritageClauses ?? []) for (const t of h.types) { const ty = ck.getTypeAtLocation(t); for (const m of n.members) if (m.name && isFn(m)) { const p = ck.getPropertyOfType(ty, m.name.getText()); if (p) for (const d of sigDecls(ck.getTypeOfSymbolAtLocation(p, m))) link(m, d); } }
      ts.forEachChild(n, visit); })(sf); }
  const callers = new Map(); for (const i of info.values()) for (const c of i.calls) (callers.get(c.to) ?? callers.set(c.to, []).get(c.to)).push({ i, c });
  // 数组循环的回调要等，外面的函数也就要等
  const LOOP = /^(map|flatMap|forEach|filter|some|every|find|findIndex|findLast|findLastIndex|reduce|sort|toSorted|from|replace|replaceAll)$/;
  const outer = new Map(); for (const l of lib) if (LOOP.test(l.name)) (outer.get(l.f) ?? outer.set(l.f, []).get(l.f)).push(fnOf(l.call));
  for (const p of pass) if (!already(p.call)) (outer.get(p.f) ?? outer.set(p.f, []).get(p.f)).push(p.from);
  const promised = d => { try { const t = ck.getReturnTypeOfSignature(ck.getSignatureFromDeclaration(d)); return (t.isUnion() ? t.types : [t]).some(x => x.getSymbol()?.name === "Promise"); } catch { return false; } };
  const need = new Set(), why = new Map(), q = []; const add = (f, w) => { if (need.has(f) || !isSig(f)) return; need.add(f); why.set(f, w); q.push(f); };
  for (const i of info.values()) if (i.db.length) add(i.f, null);
  while (q.length) { const f = q.pop(), i = get(f); const stop = promised(f) ; // 已经是异步的：调它的人本来就在等，或者本来就不等
    if (stop) continue; for (const l of i.links) if (!promised(l) && !tells(l)) add(l, f);
    for (const { i: c, c: call } of callers.get(f) ?? []) if (!already(call.n)) add(c.f, f); for (const o of outer.get(f) ?? []) add(o, f); }
  const where = n => rel(n.getSourceFile()) + ":" + (n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1);
  return { ts, K, cfg, files, program, ck, rel, info, need, why, callers, lib, isFn, isSig, isAsync, fnOf, sym, sigDecls, nameOf, where, unparen, promised, mine, ENTRY, STMT, SYNC_FILES, LOOP, get, pass, bareT, already, news, later, tells };
}
module.exports = { load };
