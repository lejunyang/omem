// 交给外部库或 Node 的 async 回调：它们不等、也不管出错。列出来逐个看，只通知的改用 dbLater，要结果的确认对方会等。
const ts = require("typescript"), K = ts.SyntaxKind; const cfg = ts.getParsedCommandLineOfConfigFile("tsconfig.json", {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: e => { throw e; } });
const p = ts.createProgram(cfg.fileNames, cfg.options), ck = p.getTypeChecker(), base = process.cwd().replace(/\\/g, "/") + "/"; let n0 = 0;
const isFn = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n); const isPT = t => (t.isUnion() ? t.types : [t]).some(x => /^Promise(Like)?$/.test(x.getSymbol()?.name ?? ""));
for (const sf of p.getSourceFiles()) { const f = sf.fileName.replace(base, ""); if (sf.isDeclarationFile || !/^(src|plugins)\//.test(f)) continue;
  (function v(n) { ts.forEachChild(n, v); if (!isFn(n)) return; const s = ck.getSignatureFromDeclaration(n); if (!s || !isPT(s.getReturnType())) return;
    // 往外找它交给了谁：直接当参数，或者放在当参数的对象里
    let q = n.parent, via = ""; while (q && (ts.isPropertyAssignment(q) || ts.isObjectLiteralExpression(q) || ts.isParenthesizedExpression(q) || ts.isSpreadAssignment(q))) { if (ts.isPropertyAssignment(q)) via = q.name.getText(sf) + (via && "." + via); q = q.parent; } if (ts.isMethodDeclaration(n)) via = n.name.getText(sf);
    if (!q || !(ts.isCallExpression(q) || ts.isNewExpression(q)) || !q.arguments?.length) return; const name = q.expression.getText(sf).slice(-50); const d = ck.getResolvedSignature(q)?.declaration; const from = d?.getSourceFile().fileName ?? "?"; if (!/node_modules|lib\.|\?/.test(from)) return;
    if (/\.(map|then|catch|finally|filter|forEach|flatMap|reduce|handler|get|post|put|patch|delete|addHook|race|all)$/.test(name) || /^(setTimeout|setInterval|setImmediate)$/.test(name)) return;
    n0++; console.log(f + ":" + (sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1), name.replace(/\s+/g, " "), via, "|", n.getText(sf).replace(/\s+/g, " ").slice(0, 90)); })(sf); }
console.log(n0);
