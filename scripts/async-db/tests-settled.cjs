// 测试里“建一条运行，紧接着手动改它的状态”，而执行器正开着：两句之间运行就被领走了。包进同一轮。
// node scripts/async-db/tests-settled.cjs [--dry]
const ts = require("typescript"), fs = require("fs"), path = require("path");
const dry = process.argv.includes("--dry");
const files = fs.readdirSync("test", { recursive: true }).map(f => path.join("test", f).replace(/\\/g, "/")).filter(f => f.endsWith(".test.ts"));
let changed = 0; const left = [];
for (const file of files) {
  let text = fs.readFileSync(file, "utf8");
  if (!/startWorker\(|\bboot\(/.test(text)) continue;
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), edits = [];
  const line = n => src.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const inTurn = n => { for (let p = n; p; p = p.parent) if (ts.isCallExpression(p) && /^(dbTurn|dbAfter|dbLater|tx)$/.test(p.expression.getText())) return true; return false; };
  const isUpdate = (s, name) => ts.isExpressionStatement(s) && /^await run\(/.test(s.getText()) && /update runs set/.test(s.getText()) && new RegExp(`\\b${name}\\b`).test(s.getText());
  const visit = n => {
    if (n.statements) for (let i = 0; i < n.statements.length; i++) {
      const s = n.statements[i];
      if (ts.isVariableStatement(s) && !inTurn(s)) {
        const d = s.declarationList.declarations, last = d[d.length - 1];
        if (last.initializer && ts.isAwaitExpression(last.initializer) && /^createRun\(/.test(last.initializer.expression.getText())) {
          const names = ts.isIdentifier(last.name) ? [last.name.text] : last.name.elements.map(e => e.name.text);
          const j = [1, 2, 3, 4, 5, 6, 7, 8].find(k => n.statements[i + k] && names.some(x => isUpdate(n.statements[i + k], x)));
          if (j === 1 && ts.isIdentifier(last.name)) {
            const next = n.statements[i + 1], pad = /[ \t]*$/.exec(text.slice(0, s.getStart()))[0];
            edits.push([last.initializer.getStart(), next.getEnd(), `await dbTurn(async () => {\n${pad}  const ${last.name.text} = ${last.initializer.getText()};\n${pad}  ${next.getText()}\n${pad}  return ${last.name.text};\n${pad}});`]);
          } else if (j) left.push(`${file}:${line(s)}`);
        }
      }
      if (ts.isExpressionStatement(s) && !inTurn(s) && /^await run\([\s\S]*update runs set[\s\S]*await createRun\(/.test(s.getText()))
        edits.push([s.getStart(), s.getEnd(), `await dbTurn(async () => { ${s.getText()} });`]);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  if (!edits.length) continue;
  changed += edits.length;
  console.log(file, edits.length);
  if (dry) continue;
  for (const [a, b, t] of edits.sort((x, y) => y[0] - x[0])) text = text.slice(0, a) + t + text.slice(b);
  const m = /import \{([^}]*)\} from "((?:\.\.\/)+src\/core\/db\.ts)";/.exec(text);
  if (!m) { left.push(`${file} 没有引入 core/db`); }
  else if (!/\bdbTurn\b/.test(m[1])) text = text.slice(0, m.index) + `import { ${m[1].split(",").map(x => x.trim()).filter(Boolean).concat("dbTurn").join(", ")} } from "${m[2]}";` + text.slice(m.index + m[0].length);
  fs.writeFileSync(file, text);
}
console.log(changed, "处；要手工看的：\n" + left.join("\n"));
