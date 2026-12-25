// 原来就异步的实现，放在不等结果的签名后面：转换后不能变成被等着。
const g = require("./graph.cjs").load({ tests: !!process.argv[2] }), { info, need, promised, rel, where, nameOf, ts, ck } = g; const by = new Map();
for (const i of info.values()) for (const s of i.links) if (need.has(s) && !promised(s) && promised(i.f)) (by.get(s) ?? by.set(s, []).get(s)).push(i.f);
const others = new Map(); for (const i of info.values()) for (const s of i.links) if (by.has(s) && !promised(i.f) && need.has(i.f)) others.set(s, (others.get(s) ?? 0) + 1);
let n = 0; for (const [s, fs] of [...by].sort((a, b) => b[1].length - a[1].length)) { n += fs.length; const t = s.type?.getText() ?? "?"; console.log(where(s), nameOf(s).slice(0, 30), "返回", t.slice(0, 40), "| 异步实现", fs.length, "| 会变异步的", others.get(s) ?? 0, "|", fs.slice(0, 4).map(where).join(" ")); } console.log(by.size, n);
