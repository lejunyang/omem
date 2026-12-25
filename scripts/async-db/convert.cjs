// 把查库的代码原地改成异步：node --max-old-space-size=12288 scripts/async-db/convert.cjs [报告文件] [--dry]
// 在“只换了数据库入口”的提交上跑；类型按换之前的入口算（graph.cjs）。
const g = require("./graph.cjs").load({ tests: true }), u = require("./units.cjs")(g), fs = require("fs"), path = require("path");
const { ts, K, need, info, isFn, isAsync, fnOf, sym, ck, rel, promised, where, unparen, lib, SYNC_FILES, ENTRY, LOOP, pass, bareT, already, later } = g;
const DRY = process.argv.includes("--dry"), REPORT = process.argv[2]?.startsWith("--") ? null : process.argv[2];
const report = { files: 0, functions: 0, signatures: 0, awaits: 0, loops: 0, turns: 0, iterates: 0, throws: 0, odd: [], turnAt: [] };
const odd = (n, what) => report.odd.push(where(n) + " " + what);

const HELP = { map: "seqMap", flatMap: "seqFlatMap", forEach: "seqEach", filter: "seqFilter", some: "seqSome", every: "seqEvery", find: "seqFind", findIndex: "seqFindIndex", findLast: "seqFindLast", reduce: "seqReduce", replace: "seqReplace", replaceAll: "seqReplace", from: "seqMap" };
const dbAt = new Map(), callAt = new Map();
for (const i of info.values()) { for (const d of i.db) dbAt.set(d.n, d); for (const c of i.calls) callAt.set(c.n, c); }
const libAt = new Map(lib.map(l => [l.n, l]));
const isGen = d => !!d.asteriskToken;
const willAwait = d => need.has(d) && !promised(d) && !isGen(d);
// 逐行读出来的：iterate 本身、它放进的变量、会查库的生成器
const streamed = e => { e = unparen(e); if (!e) return false; if (ts.isCallExpression(e)) return (dbAt.has(e) && /iterate/.test(dbAt.get(e).kind)) || (callAt.has(e) && isGen(callAt.get(e).to) && need.has(callAt.get(e).to)); if (ts.isConditionalExpression(e)) return streamed(e.whenTrue) || streamed(e.whenFalse); if (ts.isIdentifier(e)) { const d = ck.getSymbolAtLocation(e)?.valueDeclaration; return !!d && ts.isVariableDeclaration(d) && !!d.initializer && streamed(d.initializer); } return false; };
// 这个调用原来当场有结果、现在要等
const passAt = new Map(); for (const p of pass) (passAt.get(p.call) ?? passAt.set(p.call, []).get(p.call)).push(p.f);
const newly = n => ts.isCallExpression(n) && !already(n) && ((passAt.get(n)?.some(willAwait) ?? false) || (dbAt.has(n) && !/^(iterate|stmt\.iterate|stmt\.columns)$/.test(dbAt.get(n).kind)) || (callAt.has(n) && willAwait(callAt.get(n).to)));
const loopCb = n => { if (!ts.isCallExpression(n) || !n.arguments.length) return null; for (const a of n.arguments) { const l = libAt.get(a); if (l && l.call === n && LOOP.test(l.name) && willAwait(l.f)) return { l, a }; } return null; };
const testFile = f => /^test\//.test(f);
// expect(() => 会等的).toThrow(…)
const thrown = n => { if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || !/^toThrow/.test(n.expression.name.text)) return null; let e = n.expression.expression, not = false; if (ts.isPropertyAccessExpression(e) && e.name.text === "not") { e = e.expression; not = true; } if (!ts.isCallExpression(e) || e.expression.getText() !== "expect") return null; const f = e.arguments[0]; if (!f) return null; if (isFn(f) ? willAwait(f) : false) return { e, f, not }; return null; };

// ---- 一件事开始的地方：自己拿“这一轮” ----
const starts = require("./starts.cjs")(g, u).filter(x => (x.w || /^lib (on|once|addEventListener)$/.test(x.kind)) && /^src\//.test(rel(x.n.getSourceFile())));
const lazy = new Set(), ticks = new Set(), wrapBody = new Set(), wrapCall = new Set(), wrapRef = new Set();
const wrapNow = new Set();
const EVENTS = /^left (then|catch|finally|pass)$|^lib (on|once|addEventListener|setTimeout|setInterval|setImmediate|queueMicrotask|execFile|addHook|get|head|all)$/;
for (const s of starts) { const decl = s.to, from = s.n;
  if (/^lib on(ce)?$/.test(s.kind) && /^process\.on(ce)?$/.test(from.parent.expression?.getText() ?? "")) { odd(from, "进程的事件：退出时等不到别的线程"); continue; }
  if (s.kind === "lib setInterval") { if (!isAsync(isFn(from) ? from : decl) && !promised(isFn(from) ? from : decl)) { ticks.add(from); report.turnAt.push(where(from) + " " + s.kind); continue; } }
  if (s.kind === "left now") { wrapNow.add(from); report.turnAt.push(where(from) + " " + s.kind); continue; }
  if (s.kind === "start") { const t = ck.getTypeAtLocation(from); if (t.isUnion()) odd(from, "可能没有结果的启动"); let inArgs = false; for (const a of from.arguments) (function v(n) { if (isFn(n)) return; if (newly(n)) inArgs = true; ts.forEachChild(n, v); })(a); if (inArgs) odd(from, "启动时现查的参数"); wrapCall.add(from); report.turnAt.push(where(from) + " " + s.kind); }
  else if (s.kind === "side by side" || EVENTS.test(s.kind)) { if (s.kind === "lib get" && !/fastify/.test(ck.getSymbolAtLocation(s.n.parent.expression)?.declarations?.[0]?.getSourceFile().fileName ?? "")) continue;
    const bus = rel(ck.getResolvedSignature(from.parent)?.declaration?.getSourceFile() ?? from.getSourceFile()) === "src/core/event-bus.ts", target = isFn(from) ? from : decl; if (bus) { if (isAsync(target) || promised(target)) odd(from, "原来就异步的监听"); lazy.add(target); }
    if (isFn(from)) wrapBody.add(from); else if (/on|once|addEventListener/.test(s.kind) && isFn(decl) && decl.getSourceFile() === from.getSourceFile()) wrapBody.add(decl); else { if (bus) odd(from, "监听者写在别的文件"); wrapRef.add(from); } report.turnAt.push(where(from) + " " + s.kind); } }

// 只通知的回调：实现要写库的，排到后面写
const laterFn = new Set(), laterRef = new Set();
for (const [n, f] of later) if (willAwait(f)) { if (isFn(n)) laterFn.add(n); else laterRef.add(n); }
function convert(sf) {
  const text = sf.text, file = rel(sf), names = new Map(); // 要引入的：路径 → 名字
  const imp = (f, n) => { (names.get(f) ?? names.set(f, new Set()).get(f)).add(n); return n; };
  /* 模块清单只引入类型和常量：引入整个入口会和迁移绕成一圈 */ const turnName = () => imp(/\/module(\.ts|\/[\w-]+\.ts)$/.test(sf.fileName) && !/from "[.\/]+core\/db\.ts"/.test(text) ? "src/kernel/db/turn.ts" : "src/core/db.ts", "dbTurn"), seq = n => imp("src/core/seq.ts", n);
  const lead = n => text.slice(n.getFullStart(), n.getStart(sf));
  const raw = n => { let o = "", pos = n.getFullStart(); n.forEachChild(c => { o += text.slice(pos, c.getFullStart()) + emit(c); pos = c.getEnd(); if (c === n.expression && broken(c) && continues(n)) o += ts.isPropertyAccessExpression(n) ? "?" : "?."; }); return o + text.slice(pos, n.getEnd()); };
  const bare = n => emit(n).slice(lead(n).length);
  // 可选链断开在 await 的括号里，后面一节要重新写成可选
  const optional = n => !!(n.flags & ts.NodeFlags.OptionalChain);
  const broken = c => (newly(c) || !!loopCb(c)) && optional(c);
  const continues = p => optional(p) && !p.questionDotToken && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p));
  const wrapAwait = (n, s) => { const p = n.parent; if (ts.isAwaitExpression(p)) return s; report.awaits++;
    const paren = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p) || ts.isNonNullExpression(p) || ts.isNewExpression(p) || ts.isTaggedTemplateExpression(p)) && p.expression === n || ts.isTaggedTemplateExpression(p);
    return paren ? `(await ${s})` : `await ${s}`; };
  const inTry = n => { for (let p = n.parent, c = n; p && !isFn(p); c = p, p = p.parent) if (ts.isTryStatement(p) && (p.tryBlock === c || (p.finallyBlock && p.finallyBlock !== c))) return true; return false; };
  // 直接返回的调用不用等：外面的函数本来就返回 promise
  const tail = n => { let p = n.parent, c = n; while (ts.isParenthesizedExpression(p)) { c = p; p = p.parent; } const slot = callAt.has(n) && !isFn(callAt.get(n).to); if (slot) return false; if (ts.isReturnStatement(p)) return !inTry(p); return ts.isArrowFunction(p) && p.body === c; };
  const narrowed = (n, a) => { if (isFn(a) && a.type && ts.isTypePredicateNode(a.type) && a.type.type) return a.type.type.getText(sf); const el = t => { const ar = ck.getNonNullableType(t); return ck.isArrayType(ar) || ck.isTupleType(ar) ? ck.getTypeArguments(ar)[0] : null; }; const was = el(ck.getTypeAtLocation(n.expression.expression)), now = el(ck.getTypeAtLocation(n)); if (!was || !now || was === now) return null; const a1 = ck.typeToString(was), b1 = ck.typeToString(now, n, ts.TypeFormatFlags.NoTruncation); return a1 === ck.typeToString(now) ? null : /\bimport\(|\.\.\./.test(b1) ? (odd(n, "过滤后的类型写不出来 " + b1.slice(0, 60)), null) : /[|&]/.test(b1) ? `(${b1})` : b1; };
  function call(n) {
    const lp = loopCb(n);
    if (lp) { report.loops++; const { l, a } = lp, e = n.expression, helper = HELP[l.name]; let recv, rest;
      if (l.name === "from") { recv = n.arguments[0]; rest = bare(n.arguments[1]); if (ts.isObjectLiteralExpression(recv)) { const s = `${seq("seqMap")}(Array.from(${bare(recv)}), ${rest})`; return tail(n) ? s : wrapAwait(n, s); } }
      else { if (!helper) { odd(n, "不能等的回调 " + l.name); return raw(n).slice(lead(n).length); } recv = e.expression; const t = ck.getTypeAtLocation(recv), nm = (t.isUnion() ? t.types.find(x => x.getSymbol()) ?? t : t).getSymbol()?.name; if (l.name === "forEach" && /Map/.test(nm ?? "")) odd(n, "Map.forEach"); rest = n.arguments.map(x => bare(x)).join(", "); }
      const u_ = ts.isParenthesizedExpression(recv) ? recv.expression : recv; let r = bare(u_); if (newly(u_) || loopCb(u_)) r = r.replace(/^\((await [\s\S]*)\)$/, "$1");
      if (l.name === "reduce" && n.arguments.length < 2) odd(n, "reduce 没有初值");
      const s = e.questionDotToken || (optional(n) && !ts.isIdentifier(unparen(recv))) ? `${seq("maybe")}(${r}, (xs) => ${seq(helper)}(xs, ${rest}))` : `${seq(helper)}(${r}, ${rest})`;
      const kept = l.name === "filter" && narrowed(n, a); if (kept) { report.awaits++; return ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent) || ts.isSpreadElement(n.parent) ? `(await ${s} as ${kept}[])` : `await ${s} as ${kept}[]`; }
      return tail(n) ? s : wrapAwait(n, s); }
    const th = testFile(file) && thrown(n);
    if (th) { report.throws++; const args = n.arguments.map(bare).join(", "), name = n.expression.name.text, f = bare(th.f), extra = th.e.arguments.slice(1).map(x => ", " + bare(x)).join(""); return th.not ? `await expect((${f})()${extra}).resolves.not.${name}(${args})` : `await expect(${f}${extra}).rejects.${name}(${args})`; }
    if (wrapNow.has(n)) { report.turns++; const f = unparen(n.expression); if (!n.arguments.length && !f.parameters.length) return `${turnName()}(${bare(f)})`; }
    const body = raw(n).slice(lead(n).length);
    if (wrapCall.has(n) || wrapNow.has(n)) { report.turns++; return `${turnName()}(${/\bawait\b/.test(n.arguments.map(bare).join()) ? "async " : ""}() => ${body})`; }
    if (dbAt.has(n) && /iterate/.test(dbAt.get(n).kind)) { report.iterates++; let p = n.parent; while (ts.isParenthesizedExpression(p) || ts.isConditionalExpression(p)) p = p.parent; if (!(ts.isForOfStatement(p) || (ts.isVariableDeclaration(p) && /^src/.test(file)))) odd(n, "iterate 不在 for 里"); return body; }
    return newly(n) ? (tail(n) ? body : wrapAwait(n, body)) : body; }
  const typeText = (t, sync, sig) => { const s = emit(t).trim(); if (ts.isTypePredicateNode(t)) return sig ? "boolean | Promise<boolean>" : "Promise<boolean>"; if (sig && s === "void") return "unknown"; if (sig) { const p = ts.isFunctionTypeNode(t) || ts.isConditionalTypeNode(t) || ts.isInferTypeNode?.(t) ? `(${s})` : s; return `${p} | Promise<${s}>`; } return `Promise<${s}>`; };
  // 函数体里真的出现了新的 await（不算里层函数）
  const waits = f => { let hit = false; (function v(n) { if (hit || (n !== f && isFn(n))) return; if ((newly(n) || loopCb(n)) && !tail(n)) hit = true; else if (ts.isForOfStatement(n) && streamed(n.expression)) hit = true; else if (testFile(file) && thrown(n)) hit = true; ts.forEachChild(n, v); })(f.body); return hit; };
  const asks = e => { let hit = false; (function v(n) { if (hit || isFn(n)) return; if (newly(n)) hit = true; ts.forEachChild(n, v); })(e); return hit; };
  // 默认值要查库的参数，写成“给了没有”时用的类型
  const givenType = p => { if (p.type) return emit(p.type).trim(); let e = unparen(p.initializer), tailText = "";
    while (ts.isPropertyAccessExpression(e)) { tailText = `["${e.name.text}"]` + tailText; e = unparen(e.expression); }
    if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || (callAt.get(e)?.to.typeParameters?.length)) return null; return `Awaited<ReturnType<typeof ${e.expression.text}>>${tailText}`; };
  function fn(f) {
    const first = [];
    if (ts.isConstructorDeclaration(f) || ts.isAccessor(f)) { odd(f, K[f.kind]); return raw(f).slice(lead(f).length); }
    const was = isAsync(f), old = promised(f), wait = waits(f), tell = laterFn.has(f), wrap = tell || wrapBody.has(f); report.functions++;
    const lone = ts.isArrowFunction(f) && !ts.isBlock(f.body); // 表达式箭头函数，只是把一个调用传下去
    const make = !was && !wrap && (wait || (!old && !lone && !isGen(f)));
    let o = "", pos = f.getStart(sf); const body = f.body;
    const at = ts.isFunctionDeclaration(f) || ts.isFunctionExpression(f) ? f.getChildren(sf).find(c => c.kind === K.FunctionKeyword).getStart(sf) : ts.isMethodDeclaration(f) ? (f.asteriskToken ?? f.name).getStart(sf) : f.getStart(sf);
    let put = !make; const upTo = q => { const p = Math.max(q, pos); if (!put && p >= at) { o += text.slice(pos, at) + "async "; pos = at; put = true; } o += text.slice(pos, p); pos = p; };
    f.forEachChild(c => { if (c === body) return;
      if (c === f.type && tell) { upTo(c.getFullStart()); o += emit(c); pos = c.getEnd(); return; }
      if (c === f.type) { upTo(c.getStart(sf)); const t = c.getText(sf); o += old ? ((ts.isTypeReferenceNode(c) && c.typeName.getText(sf) === "Promise") || !make ? emit(c).trim() : (odd(f, "可能没有 promise 的返回"), `Promise<Awaited<${emit(c).trim()}>>`)) : isGen(f) ? emit(c).trim().replace(/^Generator</, "AsyncGenerator<") : typeText(c, true, false); pos = c.getEnd(); return; }
      if (ts.isParameter(c) && c.initializer && asks(c.initializer)) { const t = givenType(c); if (!t || !ts.isIdentifier(c.name) || !ts.isBlock(body)) odd(c, "参数默认值里查库"); else { const nm = c.name.text, given = nm + "Given"; upTo(c.getStart(sf)); o += `${given}?: ${t}`; pos = c.getEnd(); first.push(`const ${nm} = ${given} === undefined ? ${bare(c.initializer)} : ${given};`); return; } }
      upTo(c.getFullStart()); upTo(c.getStart(sf)); o += bare(c); pos = c.getEnd(); });
    upTo(body.getFullStart());
    const inside = first.length ? lead(body) + "{\n  " + first.join("\n  ") + bare(body).slice(1) : emit(body);
    if (!wrap) return o + inside;
    if (first.length) odd(f, "默认值查库又要拿一轮");
    report.turns++; const inner = ts.isBlock(body) ? bare(body) : ts.isParenthesizedExpression(body) ? bare(body) : bare(body), asyncIn = was || /\bawait\b/.test(inner);
    const open = `${tell ? imp("src/core/db.ts", "dbLater") : lazy.has(f) ? imp("src/core/db.ts", "dbTurnAtFirstQuery") : turnName()}(${asyncIn ? "async " : ""}() => `;
    return ts.isBlock(body) && !ts.isArrowFunction(f) ? o + lead(body) + `{ return ${open}${inner}); }` : o + lead(body) + open + inner + ")"; }
  const inOp = (n, s) => ts.isBinaryExpression(n.parent) || ts.isConditionalExpression(n.parent) ? `(${s})` : s;
  function emit(n) {
    if (ticks.has(n)) { report.turns++; const s = isFn(n) ? fn(n) : n.getText(sf); return lead(n) + `${imp("src/core/db.ts", "oneAtATime")}(${s})`; }
    if (laterRef.has(n)) { report.turns++; const t = ts.isShorthandPropertyAssignment(n) ? n.name.text : n.getText(sf), k = g.sigDecls(ts.isShorthandPropertyAssignment(n) ? ck.getTypeOfSymbolAtLocation(ck.getShorthandAssignmentValueSymbol(n), n) : ck.getTypeAtLocation(n))[0]?.parameters.length ?? 0, ps = ["a", "b", "c", "d", "e"].slice(0, k).join(", "); return lead(n) + (ts.isShorthandPropertyAssignment(n) ? t + ": " : "") + inOp(n, `(${ps}) => ${imp("src/core/db.ts", "dbLater")}(() => ${t}(${ps}))`); }
    if (isFn(n) && !ticks.has(n) && (need.has(n) || wrapBody.has(n))) return lead(n) + fn(n);
    if (!isFn(n) && ts.isFunctionLike(n) && need.has(n) && !promised(n) && n.type && !(bareT(n) && !g.callers.has(n))) { report.signatures++; let o = "", pos = n.getFullStart(); const over = ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n); n.forEachChild(c => { o += text.slice(pos, c.getFullStart()); if (c === n.type) o += lead(c) + typeText(c, true, !over); else o += emit(c); pos = c.getEnd(); }); return o + text.slice(pos, n.getEnd()); }
    if (ts.isCallExpression(n)) return lead(n) + call(n);
    if (wrapRef.has(n)) { report.turns++; const cps = g.sigDecls(ck.getContextualType(n))[0]?.parameters, most = !cps || cps.at(-1)?.dotDotDotToken ? 9 : cps.length, has = g.sigDecls(ck.getTypeAtLocation(n))[0]?.parameters.length ?? 0; const ps = ["a", "b", "c", "d", "e"].slice(0, Math.min(most, has)).join(", "); return lead(n) + inOp(n, `(${ps}) => ${turnName()}(() => ${n.getText(sf)}(${ps}))`); }
    if (ts.isForOfStatement(n) && !n.awaitModifier) { if (streamed(n.expression)) { const s = raw(n).slice(lead(n).length); return lead(n) + s.replace(/^for\s*\(/, "for await ("); } }
    // ReturnType<typeof f>，f 变成异步了
    if (ts.isTypeReferenceNode(n) && n.typeName.getText(sf) === "ReturnType" && n.typeArguments?.length === 1) { const a = n.typeArguments[0]; const ds = g.sigDecls(ck.getTypeAtLocation(a)); if (ds.some(willAwait)) return lead(n) + `Awaited<${raw(n).slice(lead(n).length)}>`; }
    return raw(n); }
  let out = raw(sf) + text.slice(sf.getEnd());
  // 引入
  for (const [f, set] of names) { if (f === file) continue; let r = path.posix.relative(path.posix.dirname(file), f); if (!r.startsWith(".")) r = "./" + r;
    const re = new RegExp(`import \\{([^}]*)\\} from "${r.replace(/[.*+?^$\\/]/g, "\\$&")}";`), m = re.exec(out);
    if (m) { const have = m[1].split(",").map(s => s.trim()).filter(Boolean); for (const x of set) if (!have.includes(x)) have.push(x); out = out.replace(re, () => `import { ${have.join(", ")} } from "${r}";`); }
    else { const line = `import { ${[...set].sort().join(", ")} } from "${r}";\n`; const last = sf.statements.filter(ts.isImportDeclaration).at(0); if (last) { const head = text.slice(0, last.getStart(sf)); out = head + line + out.slice(head.length); } else out = line + out; } }
  return out; }

const changed = [];
for (const sf of g.program.getSourceFiles()) { const f = rel(sf); if (!/^(src|test|scripts|packages|plugins)\//.test(f) || /^scripts\/async-db\//.test(f) || SYNC_FILES.test(f) || sf.isDeclarationFile) continue; const t = convert(sf); if (t !== sf.text) { changed.push(f); if (!DRY) fs.writeFileSync(f, t); } }
report.files = changed.length;
console.log(JSON.stringify({ ...report, odd: report.odd.length, turnAt: report.turnAt.length }));
if (REPORT) fs.writeFileSync(REPORT, JSON.stringify({ ...report, changed }, null, 1));
