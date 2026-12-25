// 还没等到的东西放进了别的东西里：成了一组 promise 的数组、对象里一个字段是 promise。类型检查只在有写明类型的地方会报。逐个看。
const ts = require("typescript"), K = ts.SyntaxKind; const cfg = ts.getParsedCommandLineOfConfigFile("tsconfig.json", {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: e => { throw e; } });
const p = ts.createProgram(cfg.fileNames, cfg.options), ck = p.getTypeChecker(), base = process.cwd().replace(/\\/g, "/") + "/"; let n0 = 0;
const isP = t => t.isUnion?.() ? t.types.some(isP) : ["Promise", "PromiseLike"].includes(t.symbol?.name ?? ""); const isArr = t => { if (t.isUnion?.()) return t.types.some(isArr); if (!ck.isArrayType(t) && !ck.isTupleType(t)) return false; return (ck.getTypeArguments(t) ?? []).some(isP); };
const pat = new RegExp(process.argv[2] ?? "^(src|plugins)/");
for (const sf of p.getSourceFiles()) { const f = sf.fileName.replace(base, ""); if (sf.isDeclarationFile || !pat.test(f) || /kernel\/db\/(turn|threads|sync)/.test(f)) continue;
  const say = (n, what) => { n0++; console.log(f + ":" + (sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1), what, "|", n.getText(sf).replace(/\s+/g, " ").slice(0, 150)); };
  (function v(n) { ts.forEachChild(n, v);
    if (ts.isCallExpression(n) || ts.isArrayLiteralExpression(n)) { let t; try { t = ck.getTypeAtLocation(n); } catch { return; } if (isArr(t)) { let q = n.parent; while (ts.isParenthesizedExpression(q) || ts.isSpreadElement(q) || ts.isArrayLiteralExpression(q) || ts.isAsExpression(q)) q = q.parent; if (ts.isCallExpression(q) && /^Promise\.(all|allSettled|race|any)$|^(untilAbort|settle)/.test(q.expression.getText(sf))) return; say(n, "数组"); } }
    if (ts.isPropertyAssignment(n)) { const t = ck.getTypeAtLocation(n.initializer); if (isP(t)) say(n, "字段"); }
    if (ts.isShorthandPropertyAssignment(n)) { const s = ck.getShorthandAssignmentValueSymbol(n), t = s && ck.getTypeOfSymbolAtLocation(s, n); if (t && isP(t)) say(n, "字段"); }
    if (ts.isTemplateSpan(n)) { if (isP(ck.getTypeAtLocation(n.expression))) say(n, "文字"); }
    if (ts.isSpreadAssignment(n) && isP(ck.getTypeAtLocation(n.expression))) say(n, "展开");
  })(sf); }
console.log(n0);
