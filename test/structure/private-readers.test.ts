import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * “仅私下”（docs/v2/context/capture-privacy.md 第 2 节）的读取判断只有一处：src/kernel/identity/visibility/private.ts。
 * 给人或 Agent 看的入口（工具、接口、注入、按 id 预览）直接从材料、记忆、页面、事项四张表里取正文或标题时，
 * 要经过它；不经过的列在这里，写明为什么用不着。
 */
const ENTRY = /(^|\/)(tools|http)\/[^/]+\.ts$|(^|\/)(tools|http|injection|[a-z-]+-http)\.ts$|kernel\/base\/lookup\.ts$/;
const JUDGED = /visibility\/private\.ts|identity\/visibility\.ts|visibility <> 'private'/;
const CONTENT = /select\s[^;`"]*?\b(?:content|title|text|body|summary|subject|detail|\*)\b[^;`"]*?\b(?:from|join)\s+(?:memories|items|pages|sources)\b/;
const EXEMPT: Record<string, string> = {
  "src/app/http/asks.ts": "提问人自己的提问卡片，取它所在会话的名字",
  "src/app/http/runs.ts": "事项先经 can(items.view) 逐件核对",
  "src/kernel/tools/turn.ts": "这一轮在说的线，进会话时已按 canReadItem 核对",
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name).replaceAll("\\", "/");
    return e.isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

it("给人或 Agent 看的入口取这四张表的内容时，都经过仅私下的判断", () => {
  const found = files("src").filter(f => ENTRY.test(f)).filter(f => {
    const text = readFileSync(f, "utf8");
    return CONTENT.test(text) && !JUDGED.test(text);
  });
  expect(found.sort()).toEqual(Object.keys(EXEMPT).sort());
});

it("“仅私下”按人放行只写在一个文件里，别处不自己比较是谁的个人空间", () => {
  const own = files("src").filter(f => /visibility\s*(?:<>|!=|=)\s*'private'\s+(?:or|and)\s+[\w.]*space_id\s+in\s*\(\s*select id from spaces where kind = 'personal'/.test(readFileSync(f, "utf8")));
  expect(own).toEqual([]);
  expect(readFileSync("src/kernel/identity/visibility/private.ts", "utf8")).toContain("<> 'private' or ${alias}.space_id ${OWN}");
});
