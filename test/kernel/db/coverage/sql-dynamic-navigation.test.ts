import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { testApp } from "../../../helpers.ts";
import { all, run } from "../../../../src/core/db.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { presentHits } from "../../../../src/context/search/present.ts";
import type { Hit } from "../../../../src/context/search/search.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { pendingMetrics } from "../../../../src/context/items/pending.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { reviewTask } from "../../../../src/context/profiles/profile-jobs.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fixture = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
const at = "2026-01-01T00:00:00.000Z";

it("命中展示从各自材料批量读取正文，保留来源目录和关键词", async () => {
  const app = await fixture();
  const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "example:display", title: "示例材料", text: "退款材料正文", meta: { wikiSpaceName: "示例目录" } });
  const chunk = (await all<{ id: number }>(app.db, "select id from chunks where source_id=?", source.id))[0];
  await run(app.db, "insert into pages(id,space_id,slug,title,summary,body,hash,created_at,updated_at) values('personal/example','personal','example','示例页面','','退款页面正文','example',?,?)", at, at);
  await run(app.db, "insert into memories(id,space_id,kind,subject,content,status,created_at,updated_at) values('example-memory','personal','fact','示例','退款记忆正文','active',?,?)", at, at);
  const base = { spaceId: "personal", title: "示例", path: "", snippet: "摘要", score: 1, via: ["test"] };
  const hits: Hit[] = [
    { ...base, type: "chunk", id: String(chunk.id), sourceId: source.id },
    { ...base, type: "page", id: "personal/example" },
    { ...base, type: "memory", id: "example-memory" },
  ];
  const result = await presentHits(app, hits, "退款");
  expect(result.map(h => h.display.text)).toEqual(["退款材料正文", "退款页面正文", "退款记忆正文"]);
  expect(result[0].display.place).toBe("示例目录");
  expect(result.every(h => h.display.marks.length > 0)).toBe(true);
});

it("代码导航分别读取定义、已解析调用、导入方和仅按名称匹配的调用", async () => {
  const app = await fixture();
  const source = await upsertSource(app, { spaceId: "personal", kind: "code", uri: "example.ts", title: "示例代码", text: "export function sample() {}" });
  const caller = await upsertSource(app, { spaceId: "personal", kind: "code", uri: "caller.ts", title: "调用示例", text: "sample();" });
  for (const [kind, resolved] of [["call", true], ["call", false], ["import", true]] as const)
    await run(app.db, "insert into code_refs(source_id,space_id,from_qname,to_name,kind,line,to_source_id,to_qname) values(?,'personal','caller','sample',?,1,?,?)", caller.id, kind, resolved ? source.id : null, resolved && kind === "call" ? "sample" : null);
  const context = { app, runId: null, spaceId: "personal", userId: "owner", actor: "agent" as const, spaces: ["personal"], tools: null };
  const result = await callTool(context, "find_symbol", { name: "sample", space: "personal" });
  expect(result.isError).toBeFalsy();
  for (const text of ["定义（1）", "被调用（已解析 1）", "导入此文件的模块：caller.ts", "仅按名称匹配的调用"]) expect(result.text).toContain(text);
  const read = await callTool(context, "read_source", { source: "example.ts", space: "personal" });
  expect(read.isError).toBeFalsy(); expect(read.text).toContain("export function sample()");
});

it("待确认指标的范围 CTE 返回本人指标；自定义档案的无历史复核素材保持零条", async () => {
  const app = await fixture();
  await run(app.db, "insert into metrics(id,name,space_id,status,created_at,updated_at) values('example-metric','示例指标','personal','proposed',?,?)", at, at);
  expect((await pendingMetrics(app, "owner")).map(m => m.id)).toEqual(["example-metric"]);
  saveAgentSpec(app, { name: "example-profile", description: "示例档案", prompt: "读取材料后回答。" }, "user");
  const review = await reviewTask(app, "example-profile", at);
  expect(review.runs).toBe(0); expect(review.task).toContain("Agent 档案 example-profile");
});
