import { afterEach, expect, it } from "vitest";
import "../../../src/main.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { issueToolToken, revokeToolToken } from "../../../src/kernel/tools/tokens.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { createRun, addRunEvent } from "../../../src/kernel/agent/run/runs.ts";
import type { PreparedRun } from "../../../src/kernel/agent/run/runner.ts";
import { responseDigest } from "../../../src/kernel/agent/runs/source-receipts.ts";
import { toolOutput } from "../../../src/kernel/agent/acp/updates.ts";
import { coldContext } from "../../../src/kernel/agent/session/history.ts";
import { getThread } from "../../../src/kernel/agent/session/threads.ts";
import { afterCompaction, checkedHandover, resumedLeads } from "../../../src/kernel/agent/session/recovery.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { openingBlock } from "../../../src/context/search/opening/opening.ts";
import { collectCase } from "../../../src/loops/improve/evals/cases.ts";
import { labelHistory, saveDraft } from "../../../src/loops/improve/evals/knowledge/expectations.ts";
import { oldSource, pastAsk, testApp } from "./eval-fixture.ts";

const tokens: string[] = [];
afterEach(async () => {
  syncModules({});
  for (const token of tokens.splice(0)) await revokeToolToken(token);
});
function issue({ app: _app, ...ctx }: ToolContext) {
  const t = issueToolToken(ctx);
  tokens.push(t);
  return t;
}
async function setup() {
  const app = await testApp();
  const text = "以回执为准\n" + "历史记录".repeat(1500) + "\n截止昨天\n不可当作实时结论";
  const source = await oldSource(app, "receipt.md", "退款到账", text);
  const { runId, conv } = await pastAsk(app, "退款到账怎么查", `核对退款到账的[回执](src:${source}#L3-L4)`);
  const ctx: ToolContext = { app, runId, actor: "agent", userId: "owner", tools: new Set(["read_source"]), spaces: ["personal"], spaceId: "personal" };
  const event = (type: string, data: unknown) => addRunEvent(app, runId, type, data);
  const compact = (times = 1) => event("status", { compact: { times } });
  async function echo(text: string, status = "completed") {
    let proof = {};
    const output = toolOutput([{ content: { type: "text", text } }], null, s => { proof = responseDigest(s); });
    await event("tool", { id: "read", status, title: "read_source", output, ...proof });
    return output;
  }
  async function open(from: number, to: number) {
    const r = await callTool(ctx, "read_source", { source, from, to });
    expect(r.isError, r.text.slice(0, 100)).toBe(false);
    return r.text;
  }
  return { app, runId, ctx, source, conv, compact, open, echo };
}

it("先读到错段，后端只回报一部分，最后才拿到限定条件。用实际行段和完整回报判断，裁短的日志不充数", async () => {
  const { app, runId, open, echo, compact, source } = await setup();
  const c = await collectCase(app, runId, { userId: "owner", by: "owner" });
  await saveDraft(app, "owner", c.id, { base: null, family: "退款时点", query: "能当实时结果吗", note: "核实截至时间",
    key: { required: [{ label: "时点", anyOf: [{ kind: "source", id: source, from: 3, to: 4 }] }] } });
  const trace = async () => (await labelHistory(app, "owner", c.id))[0];
  await echo(await open(1, 1));
  expect(await trace()).toMatchObject({ delivery: { results: [{ returned: "elsewhere", echoed: "elsewhere", firstRead: null }] } });
  const out = await open(2, 3);
  await echo(out.slice(0, 200));
  await echo(out, "failed");
  expect(await trace()).toMatchObject({ delivery: { results: [{ returned: "some", echoed: "elsewhere", firstRead: 2 }] } });
  expect((await echo(out)).length).toBeLessThanOrEqual(3001);
  const tail = await open(4, 4);
  expect(await trace()).toMatchObject({ delivery: { results: [{ returned: "all", echoed: "some" }] } });
  await echo(tail);
  await compact();
  expect(await trace()).toMatchObject({ delivery: { compact: 1, results: [{ returned: "all", echoed: "all" }] } });
  const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type in ('source-echo','source-read')", runId);
  expect(JSON.stringify(events)).not.toContain("不可当作实时结论");
  await run(app.db, "update sources set deleted_at=updated_at where id=?", source);
  expect(await trace()).toMatchObject({ unavailable: true });
});

it("同轮压缩后只交接一次可重读的引用，重读后不重复给，改版、窄范围和停用不带旧证据", async () => {
  const { app, ctx, compact, open, echo, source } = await setup();
  await echo(await open(3, 4));
  const token = issue(ctx);
  expect(await afterCompaction(ctx, "search")).toBe("");
  await compact();
  expect(await afterCompaction(ctx, "read_item")).toBe("");
  const hint = await afterCompaction(ctx, "search");
  expect(hint).toContain(`src:${source}#L3-L4`);
  expect(hint).toContain("后端完整回报");
  expect(hint).not.toContain("不可当作实时结论");
  expect(await afterCompaction(ctx, "search")).toBe("");
  await compact(2);
  await open(1, 4);
  expect(await afterCompaction(ctx, "search")).toBe("");
  const note = `退款底稿 src:${source}#L3-L4 有未决条件`;
  expect(await checkedHandover(app, token, note)).toContain("前面查过的依据");
  expect(await checkedHandover(app, issue({ ...ctx, spaces: [] }), note)).not.toContain("退款底稿");
  syncModules({ context: { disabled: ["pages"] } });
  expect(await checkedHandover(app, token, note)).toContain(source);
  await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "receipt.md", text: "已改版", title: "退款到账" });
  expect(await checkedHandover(app, token, note)).not.toContain(source);
});

it("换会话只补同一项工作的依据，保留开场预算，来源修改和不相关的新话题不继承", async () => {
  const { app, ctx, conv, open, compact, source } = await setup();
  await open(3, 4);
  const next = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", taken: true, title: "这次退款到账呢" });
  const prep = { tools: ctx.tools, token: issue({ ...ctx, runId: next.id }), recall: { userId: ctx.userId } } as PreparedRun;
  const ask = (fresh: boolean, text = "这次退款到账呢") => resumedLeads(app, next.id, prep, conv, fresh, text, []);
  expect(await ask(false)).toEqual([]);
  expect(await ask(true, "如何修改邮箱")).toEqual([]);
  const thread = await getThread(app, conv);
  const history = () => coldContext(app, { ...thread, summary: "底稿的摘要 src:" + source, summaryAt: new Date().toISOString() },
    undefined, [], true, "owner", prep.token);
  expect(await history()).toContain("底稿的摘要");
  const restarted = await ask(true);
  expect(restarted).toMatchObject([{ ref: "src:" + source, recovered: true }]);
  expect(openingBlock("turn", restarted)).toContain("送达未知");
  expect(openingBlock("turn", restarted)).not.toContain("还没读过");
  await compact();
  expect(await ask(false)).toHaveLength(1);
  app.config.search.opening.later = 0;
  expect(await ask(false)).toEqual([]);
  await run(app.db, "update sources set updated_at=? where id=?", new Date().toISOString(), source);
  expect(await ask(true)).toEqual([]);
  const tooLong = "旧结论" + "条件".repeat(1000) + "[原文](src:" + source + "#L3-L4)";
  await run(app.db, "update messages set text=? where role='assistant' and conversation_id=?", tooLong, conv);
  await run(app.db, "update sources set deleted_at=updated_at where id=?", source);
  const safe = await history();
  expect(safe).not.toMatch(/旧结论|底稿的摘要/);
  expect(safe).not.toContain(source);
  expect(safe).toContain("退款到账怎么查");
});

it("共同读者、撤权、模块关闭和令牌失效都不能靠交接带回材料", async () => {
  const app = await testApp();
  await createSpace(app, { id: "team", kind: "project", name: "项目 A" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "team", "lin", "reader");
  const s = await upsertSource(app, { spaceId: "team", kind: "work", uri: "work/数据/口径/退款.md", title: "退款", text: "当月退款" });
  const turn = await createRun(app, { userId: "lin", kind: "ask", spaceId: "team", title: "查退款", taken: true });
  const ctx: ToolContext = { app, runId: turn.id, userId: "lin", spaceId: "team", spaces: ["team"], actor: "agent", tools: new Set(["read_source"]) };
  const r = await callTool(ctx, "read_source", { source: s.id });
  expect(r.isError, r.text).toBe(false);
  const token = issue(ctx), note = "底稿 src:" + s.id + "#L1-L1";
  const check = () => checkedHandover(app, token, note);
  expect(await check()).toContain(s.id);
  syncModules({ context: { disabled: ["definitions"] } });
  expect(await check()).not.toContain(s.id);
  syncModules({});
  await setVisibility(app, s.id, "restricted", []);
  expect(await check()).not.toContain(s.id);
  await revokeToolToken(token);
  expect(await check()).not.toContain(s.id);
});
