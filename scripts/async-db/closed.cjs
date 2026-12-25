// 起了不等的那段里用到了外面会变的变量：以前当场就用了，现在可能轮到它时变量已经改了。列出来逐个看，先取出来再用。
const ts = require("typescript"), K = ts.SyntaxKind; const cfg = ts.getParsedCommandLineOfConfigFile("tsconfig.json", {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: e => { throw e; } });
const p = ts.createProgram(cfg.fileNames, cfg.options), ck = p.getTypeChecker(), base = process.cwd().replace(/\\/g, "/") + "/"; let n0 = 0; const isFn = n => ts.isFunctionLike(n) && n.body;
const assigned = (n) => { const u = n.parent; return ts.isBinaryExpression(u) && u.left === n && u.operatorToken.kind >= K.FirstAssignment && u.operatorToken.kind <= K.LastAssignment || (ts.isPostfixUnaryExpression(u) || ts.isPrefixUnaryExpression(u)) && [K.PlusPlusToken, K.MinusMinusToken].includes(u.operator); };
for (const sf of p.getSourceFiles()) { const f = sf.fileName.replace(base, ""); if (sf.isDeclarationFile || !/^(src|plugins)\//.test(f)) continue;
  (function v(n) { ts.forEachChild(n, v); if (!(ts.isCallExpression(n) && ts.isIdentifier(n.expression) && /^(dbLater|dbTurn)$/.test(n.expression.text))) return; let q = n; while (ts.isPropertyAccessExpression(q.parent) || ts.isCallExpression(q.parent) && q.parent.expression === q || ts.isParenthesizedExpression(q.parent)) q = q.parent; if (!ts.isVoidExpression(q.parent) && !ts.isExpressionStatement(q.parent)) return;
    let fn = n.parent; while (fn && !isFn(fn)) fn = fn.parent; const scope = fn?.body ?? sf; const bad = new Set(); const inner = n.arguments[0]; if (!inner) return;
    (function w(m) { ts.forEachChild(m, w); if (!ts.isIdentifier(m) || ts.isPropertyAccessExpression(m.parent) && m.parent.name === m) return; const s = ck.getSymbolAtLocation(m), d = s?.valueDeclaration; if (!d || !ts.isVariableDeclaration(d) || d.parent.flags & ts.NodeFlags.Const || d.pos >= inner.pos && d.end <= inner.end) return;
      // 在同一个函数里、这一句之后还会被改
      (function z(x) { if (ts.isIdentifier(x) && x.text === m.text && x.pos > n.end && assigned(x) && ck.getSymbolAtLocation(x) === s) bad.add(m.text); ts.forEachChild(x, z); })(scope); })(inner);
    if (bad.size) { n0++; console.log(f + ":" + (sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1), [...bad].join(","), "|", n.getText(sf).replace(/\s+/g, " ").slice(0, 130)); } })(sf); }
console.log(n0);
