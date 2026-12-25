// 为什么要变：node scripts/async-db/why.cjs <路径片段> [最多几条]
const g = require("./graph.cjs").load(), { need, why, where, nameOf, isFn, rel, promised, info } = g; const [frag, max = 40] = process.argv.slice(2); let n = 0;
for (const f of need) if (isFn(f) && !promised(f) && new RegExp(frag).test(rel(f.getSourceFile()))) { if (n++ >= max) break; const c = []; for (let x = f; x && c.length < 7; x = why.get(x)) c.push(nameOf(x) + "@" + where(x).replace(/^src\//, "")); const last = info.get([...c].length ? f : f); console.log(c.join(" ← ")); } console.log(n);
