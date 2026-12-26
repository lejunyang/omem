// 只拿来看的接口（server.get，不自己写响应、不是登录和设备之间的）用 dbRead：不占这一轮，也不等别人写完。
const fs = require("fs"), { execFileSync } = require("child_process"), DRY = process.argv.includes("--dry"); let n = 0;
const files = execFileSync("git", ["grep", "-lE", "server\\.get\\(.*dbTurn\\(", "--", "src", "plugins"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
for (const f of files) {
  let s = fs.readFileSync(f, "utf8"), changed = 0;
  s = s.replace(/^(\s*server\.get\((["`])(\/[^"`]*)\2, (?:async )?(?:req|\(req\)|\(\)|_req|\(_req\)) => )dbTurn\(/gm, (m, head, _q, path) => {
    if (/^\/api\/(auth\/|share\/|peer\/|fed\/|tools|cloud-tools|operation-gate|remote\/)/.test(path)) return m;
    changed++; return head + "dbRead(";
  });
  if (!changed) continue; n += changed; console.log(changed, f);
  s = s.replace(/import \{([^}]*)\} from ("[^"]*(?:core\/db|kernel\/db\/turn)\.ts");/, (m, names, from) => { const list = names.split(",").map(x => x.trim()).filter(Boolean); const still = (s.match(/\bdbTurn\(/g) ?? []).length; const out = list.filter(x => x !== "dbTurn" || still); if (!out.includes("dbRead")) out.push("dbRead"); return `import { ${out.join(", ")} } from ${from};`; });
  if (!DRY) fs.writeFileSync(f, s);
}
console.log("共", n);
