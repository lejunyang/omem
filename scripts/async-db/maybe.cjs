// 类型是“值或者 promise”的，当成值来比较、当条件：原来同步的一支现在成了 promise，编译器不报。列出来逐个看。
const ts = require("typescript"), K = ts.SyntaxKind; let n0 = 0; const cfg = ts.getParsedCommandLineOfConfigFile("tsconfig.json", {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: e => { throw e; } });
const p = ts.createProgram(cfg.fileNames, cfg.options), ck = p.getTypeChecker(), base = process.cwd().replace(/\\/g, "/") + "/";
const isPT = x => /^Promise(Like)?$/.test(x.getSymbol()?.name ?? "");
// 只看“promise 或者别的值”的；promise 或者没有，是在看做没做着。void 也算别的值。
const isP = t => t.isUnion() && t.types.some(isPT) && t.types.some(x => !isPT(x) && !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
for (const sf of p.getSourceFiles()) { const f = sf.fileName.replace(base, ""); if (sf.isDeclarationFile || !/^(src|plugins|packages)\//.test(f)) continue;
  const hit = (n, how) => { if (ts.isAwaitExpression(n) || !isP(ck.getTypeAtLocation(n))) return; const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf)); n0++; console.log(f + ":" + (line + 1), how, n.getText(sf).slice(0, 70), "|", sf.text.split("\n")[line].trim().slice(0, 130)); };
  (function v(n) { ts.forEachChild(n, v);
    if (ts.isBinaryExpression(n)) { const o = n.operatorToken.kind; if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken, K.LessThanToken, K.GreaterThanToken, K.LessThanEqualsToken, K.GreaterThanEqualsToken, K.PlusToken].includes(o)) { hit(n.left, "比较"); hit(n.right, "比较"); } if ([K.AmpersandAmpersandToken, K.BarBarToken].includes(o)) hit(n.left, "条件"); if (o === K.QuestionQuestionToken) hit(n.left, "??"); }
    if (ts.isIfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) hit(n.expression, "条件"); if (ts.isConditionalExpression(n)) hit(n.condition, "条件"); if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) hit(n.operand, "!"); if (ts.isTemplateSpan(n)) hit(n.expression, "字符串"); if (ts.isPropertyAccessExpression(n) && !/^(then|catch|finally)$/.test(n.name.text)) hit(n.expression, "取值"); })(sf); }
console.log(n0);
