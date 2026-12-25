// 转之前先看：手工理顺过的代码按同步的入口编不编得过。
const g = require("./graph.cjs").load({ tests: true }), { ts } = g; const c = [];
for (const d of ts.getPreEmitDiagnostics(g.program)) c.push((d.file ? g.rel(d.file) + ":" + (d.file.getLineAndCharacterOfPosition(d.start).line + 1) : "") + " " + ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 200));
console.log(c.length); console.log(c.slice(0, 80).join("\n"));
