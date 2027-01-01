import { afterEach, beforeEach, expect, it } from "vitest";
import { enableDefinitions, testApp } from "../../helpers.ts";
import { proposalUsers } from "../../kernel/proposals/fixtures.ts";
import { all, one } from "../../../src/core/db.ts";
import { removeMember } from "../../../src/core/users.ts";
import { decideProposal, readProposalDetail } from "../../../src/kernel/proposals/service.ts";
import { readProposal } from "../../../src/kernel/proposals/repository.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { signedIn } from "../../../src/context/topics/access.ts";
import { catalog, previewTopic } from "../../../src/context/topics/preview.ts";
import { proposeTopic } from "../../../src/context/topics/proposal.ts";
import { readTopic } from "../../../src/context/topics/read.ts";
import { current, history, visible } from "../../../src/context/topics/store.ts";
import { examples, type Change, type Definition } from "../../../src/context/topics/schema.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "team-a";
const user = (userId: string) => ({ userId, runId: null });
const view = (userId = "owner") => signedIn(app, space, userId);
const shared = { space, scope: "space", template: "delivery" } as const;
const personal = { ...shared, scope: "personal" } as const;
beforeEach(async () => { app = await testApp(); await proposalUsers(app); });
afterEach(() => { syncModules({}); app.db.close(); });
const count = async (table: "items" | "revisions" | "head") =>
  (await one<{ n: number }>(app.db, table === "items" ? "select count(*) n from items" :
    table === "head" ? "select count(*) n from topic_heads" : "select count(*) n from topic_revisions"))!.n;
async function offer(input: Change, by = "owner") {
  const { plan } = await previewTopic(view(by), input);
  return proposeTopic(view(by), { ...input, seal: plan.seal }, null);
}
const decide = (proposal: Awaited<ReturnType<typeof offer>>, by = "owner", action: "adopt" | "undo" = "adopt") =>
  decideProposal(app, user(by), { id: proposal.id, kind: proposal.kind }, { version: proposal.version, action });
const publish = async (input: Change, by = "owner", who = by) => {
  const p = await decide(await offer(input, by), who);
  const topic = p.resultRefs[0].slice(6).split("@")[0];
  return current(view(who), topic);
};

it("成员用一句话和模板试看，原对象零写入。只能由当前空间管理者采纳一次，同义草稿不会合并或覆盖", async () => {
  const custom = { ...examples.delivery, name: "看哪一版交给谁了" };
  const fromChat: Change = { space, scope: "space", draft: custom };
  const a = await previewTopic(view("author"), fromChat), b = await previewTopic(view("reader"), shared);
  expect(a.effects).toMatchObject({ facts: 0, modelCalls: 0, actions: 0, maintenance: false });
  expect(b.sample?.rows).toEqual([]);
  expect([await count("items"), await count("head"), await count("revisions")]).toEqual([0, 0, 0]);
  const args = { ...fromChat, seal: a.plan.seal };
  const p = await proposeTopic(view("author"), args, null);
  expect(await proposeTopic(view("author"), args, null)).toEqual(p);
  const q = await proposeTopic(view("reader"), { ...shared, seal: b.plan.seal }, null);
  await expect(decide(p, "author")).rejects.toMatchObject({ status: 403 });
  await expect(decide(p, "stranger")).rejects.toMatchObject({ status: 404 });
  const saved = await decide(p, "manager");
  expect(saved.state).toBe("applied");
  expect((await proposeTopic(view("author"), args, null)).resultRefs).toEqual(saved.resultRefs);
  await expect(decide(q, "manager")).rejects.toMatchObject({ status: 409 });
  await expect(decide(p, "manager")).rejects.toMatchObject({ code: "PROPOSAL_VERSION_CONFLICT", statusCode: 409 });
  expect((await previewTopic(view("reader"), shared)).existing).toMatchObject([{ draft: { name: custom.name } }]);
  expect(await visible(view("reader"))).toHaveLength(1);
  expect([await count("items"), await count("head"), await count("revisions")]).toEqual([0, 1, 1]);
  await expect(visible(view("stranger"))).rejects.toMatchObject({ status: 403 });
});

it("换展示名保留语义。换字段和阶段列出失去的依据，两处编辑只有先采用的一份生效", async () => {
  const head = await publish(personal);
  const target = { space, scope: head.scope, topic: head.id, base: head.revision };
  const rename: Change = { ...target, draft: { ...head.draft, columns: head.draft.columns.map(c =>
    c.field === "flows.reviewer" ? { ...c, label: "本次验收" } : c) } };
  expect((await previewTopic(view(), rename)).plan).toMatchObject({ lost: [], added: [] });
  const replace: Change = { ...target, draft: { ...head.draft, stage: "check", columns: [{ field: "items.title" }, { field: "flows.assignee" }] } };
  const diff = await previewTopic(view(), replace);
  expect(diff.plan.lost).toContain("flows.reviewer");
  expect(diff.plan.added).toContain("flows.assignee#check");
  const old = await offer(rename);
  const updated = await publish(replace);
  await expect(decide(old)).rejects.toMatchObject({ status: 409 });
  expect((await current(view(), head.id)).revision).toBe(updated.revision);
  expect((await history(view(), head.id)).revisions).toHaveLength(2);
  await expect(history(view("manager"), head.id)).rejects.toMatchObject({ status: 404 });
});

it("预览与采纳之间更改了事项，或提议人已经离开，均不能使用旧依据", async () => {
  const item = await upsertItem(app, undefined, { spaceId: space, title: "核对退款日期" }, "user");
  const p = await offer(personal);
  expect(JSON.stringify((await readProposal(app.db, p))?.change)).not.toContain(item.title);
  await upsertItem(app, item.id, { title: "已补日期" }, "user");
  await expect(decide(p)).rejects.toMatchObject({ status: 409 });
  const q = await offer(shared, "author");
  await removeMember(app, space, "author");
  await expect(decide(q, "manager")).rejects.toMatchObject({ status: 403 });
  expect(await count("head")).toBe(0);
});

it("查询按原权限读当前字段。停用不动原事项，依赖恢复后从指定修订恢复，旧提议撤销不能倒写", async () => {
  const item = await upsertItem(app, undefined, { spaceId: space, title: "结算核对" }, "user");
  const p = await offer(personal), applied = await decide(p);
  const [head] = await visible(view()), topic = head.id;
  const read = () => readTopic(view(), { space, topic });
  expect((await read()).rows[0]).toMatchObject({ ref: "item:" + item.id, partial: true });
  await upsertItem(app, item.id, { title: "结算已核对" }, "user");
  expect((await read()).rows[0].values.find(v => v.field === "items.title")?.value).toBe("结算已核对");
  const off = await publish({ space, scope: "personal", topic, base: head.revision, pause: true });
  await expect(read()).rejects.toMatchObject({ status: 409 });
  const reset = { space, scope: head.scope, topic, base: off.revision, restore: head.revision };
  syncModules({ context: { disabled: ["flows"] } });
  await expect(previewTopic(view(), reset)).rejects.toMatchObject({ status: 409 });
  syncModules({});
  await publish(reset);
  await expect(decideProposal(app, user("owner"), applied.ref, { action: "undo", version: applied.version })).rejects.toMatchObject({ status: 409 });
  expect((await read()).rows).toHaveLength(1);
  expect(await count("items")).toBe(1);
  await expect(readTopic(view(), { space, topic, knownAt: head.updatedAt })).rejects.toThrow(/历史/);
  syncModules({ modules: { disabled: ["topics"] } });
  await expect(read()).rejects.toMatchObject({ status: 404 });
});

it("首次采用可以撤销，定义保留为停用。个人草稿和结果对空间管理者也不可见", async () => {
  const p = await offer(personal, "author");
  await expect(readProposalDetail(app, user("manager"), p)).rejects.toMatchObject({ status: 404 });
  const applied = await decide(p, "author");
  expect((await visible(view("author")))[0].enabled).toBe(true);
  await decideProposal(app, user("author"), applied.ref, { version: applied.version, action: "undo" });
  expect((await visible(view("author")))[0].enabled).toBe(false);
  expect((await visible(view("manager")))).toEqual([]);
});

it("按同一字段筛选口径，不能把到账的字段和下单的用途拼起来。条件及字段类型不符拒绝", async () => {
  const text = ["# sales.orders", "- 种类：表", "## 字段和取值", "| 字段 | 含义 | 用途 |", "| --- | --- | --- |",
    "| paid_at | 到账时间 | 财务对账 |", "| created_at | 下单时间 | 按下单时间统计 |"].join("\n");
  await enableDefinitions(app, space);
  await writeWorkFile(app, { spaceId: space, path: "数据/口径/示例系统/sales.orders.md", text });
  const check = (where: Definition["where"]) => previewTopic(view(), { space, scope: "personal", draft: { ...examples.dictionary, where } });
  const paid = { field: "definitions.column", op: "eq", value: "paid_at" } as const;
  const wrong = await check([paid, { field: "definitions.usage", op: "contains", value: "下单" }]);
  expect(wrong.sample?.rows[0].matches).toBe(false);
  const right = await check([paid, { field: "definitions.usage", op: "contains", value: "对账" }]);
  expect(right.sample?.matched).toBe(1);
  await expect(check([{ field: paid.field, op: "through", value: 1 }])).rejects.toThrow(/比较方式/);
  await expect(check([{ field: "items.owner", op: "eq", value: "a" }])).rejects.toThrow(/不可用/);
  await expect(previewTopic(view(), { ...shared, template: "commitments" })).rejects.toThrow(/模板/);
});

it("助手只有原工具和原空间支持时才读得到。提议尚未保存，不在普通任务中自动开启", async () => {
  const ctx: ToolContext = { app, actor: "agent", runId: null, userId: "owner", spaces: [space], spaceId: space, tools: null };
  const load = (name: string, args: Record<string, unknown>, patch: Partial<ToolContext> = {}) => callTool({ ...ctx, ...patch }, name, args);
  const member = { userId: "reader", writable: [] };
  const allowed = await load("list_topics", { space }, member);
  expect(allowed.isError, allowed.text).toBe(false);
  expect((await load("list_topics", { space: "team-b" }, { ...member, spaces: null })).isError).toBe(true);
  expect((await load("list_topics", { space }, { ...member, role: "guest" })).isError).toBe(true);
  const groups = (await catalog(view())).groups;
  expect(groups.find(g => g.scope === "space")?.templates.map(t => t.id)).toContain("delivery");
  const first = await load("preview_topic", personal);
  expect(first.isError, first.text).toBe(false);
  const args = { ...personal, seal: JSON.parse(first.text).plan.seal };
  expect((await load("propose_topic", args, member)).isError).toBe(true);
  const sent = await load("propose_topic", args);
  expect(sent.isError, sent.text).toBe(false);
  expect(await count("head")).toBe(0);
  expect((await load("list_topics", { space: "team-b" })).isError).toBe(true);
  expect((await load("preview_topic", personal, { tools: new Set(["preview_topic"]) })).isError).toBe(true);
  expect((await load("propose_topic", args, { writable: [] })).isError).toBe(true);
  expect((await all(app.db, "select id from proposals where kind='topic-definition'"))).toHaveLength(1);
  syncModules({ context: { disabled: ["topics"] } });
  expect((await load("preview_topic", personal)).isError).toBe(true);
});

it("接口用登录用户和路径限定空间，未获批准的定义不出现在目录。重复提交和伪造印章都不另起提议", async () => {
  const { default: Fastify } = await import("fastify");
  const { register } = await import("../../../src/context/topics/http.ts");
  const { checkRoute } = await import("../../../src/kernel/identity/routes.ts");
  const { HttpError } = await import("../../../src/core/util.ts");
  const server = Fastify();
  server.addHook("preHandler", async req => { await checkRoute(app, req, String(req.headers.user)); });
  server.setErrorHandler((error, _, reply) => reply.code(error instanceof HttpError ? error.status : 500).send(String(error)));
  register(server, app, req => String(req.headers.user));
  const send = (path: string, payload?: Record<string, unknown>, actor = "author") =>
    server.inject({ url: "/api/topics/team-a" + path, method: payload ? "POST" : "GET", headers: { user: actor }, payload });
  try {
    expect((await send("", undefined, "stranger")).statusCode).toBe(403);
    const draft = { scope: "personal", template: "delivery" };
    const peek = await send("/preview", draft);
    expect(peek.statusCode, peek.body).toBe(200);
    expect((await send("/preview", { ...draft, space: "team-b" })).statusCode).toBe(400);
    const input = { ...draft, seal: peek.json().plan.seal };
    expect((await send("/propose", { ...input, seal: "0".repeat(64) })).statusCode).toBe(409);
    const [a, b] = await Promise.all([send("/propose", input), send("/propose", input)]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.json()).toEqual(a.json());
    expect((await send("")).json().topics).toHaveLength(0);
    const p = await decide(a.json(), "author");
    const topic = p.resultRefs[0].slice(6).split("@")[0];
    expect((await send("/read", { topic })).statusCode).toBe(200);
    expect((await send("/read", { topic }, "manager")).statusCode).toBe(404);
    expect((await send("/propose", { ...input, template: "guide" })).statusCode).toBe(409);
    expect((await send("")).json().topics).toHaveLength(1);
  } finally { await server.close(); }
});

it("日期型临期比较按空间时区保留今天，翻页不能把已变的候选集当成上次的下一页", async () => {
  const { satisfies } = await import("../../../src/context/topics/where.ts");
  const d: Definition = { ...examples.delivery, where: [{ field: "items.due", op: "withinDays", value: 1 }] };
  const due = (value: string) => satisfies(d, [{ field: "items.due", value, state: "recorded", evidence: "item:a" }],
    Date.parse("2026-02-03T18:45:00Z"), "Asia/Shanghai");
  expect([due("2026-02-03"), due("2026-02-04"), due("2026-02-05"), due("2026-02-06")]).toEqual([false, true, true, false]);
  for (const title of ["检查导出", "检查导入"]) await upsertItem(app, undefined, { spaceId: space, title }, "user");
  const head = await publish(personal);
  const q = { space, topic: head.id, limit: 1 };
  const a = await readTopic(view(), q);
  expect(a.next).toBeTruthy();
  const b = await readTopic(view(), { ...q, cursor: a.next });
  expect(b.rows[0].ref).not.toBe(a.rows[0].ref);
  await upsertItem(app, undefined, { spaceId: space, title: "新增记录" }, "user");
  await expect(readTopic(view(), { ...q, cursor: a.next })).rejects.toMatchObject({ status: 409 });
});
