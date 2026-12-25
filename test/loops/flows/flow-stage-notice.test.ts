import { seqFilter } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { notify, type Notification } from "../../../src/kernel/asks/notify.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { reportStage, startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage, itemFlow, progress } from "../../../src/loops/flows/store.ts";
import { withoutBareIds } from "../../../src/loops/flows/stages/notice.ts";
import { itemNotificationCard } from "../../../src/adapters/channels/lark/cards/notification-cards.ts";

const apps: App[] = [];
afterEach(async () => {
  await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const stage = (id: string, name: string, extra = {}) => ({ id, name, by: { run: {} }, ...extra });
async function setup() {
  const app = await testApp(); apps.push(app);
  app.config.webUrl = "https://omem.example.test";
  const item = await upsertItem(app, undefined, { title: "评审小王的退款改造", spaceId: "personal" }, "user");
  await saveFlow(app, YAML.stringify({ id: "demo", name: "评审别人的需求", stages: [stage("review", "评审结论"), stage("comment", "发到合并请求", { note: "发完告诉本人一句" }), stage("final", "收尾")] }), "user");
  await startFlow(app, item.id, "demo", { actor: "owner", userId: "owner" });
  const s = (id: string) => getStage(app, item.id, id);
  const ctx = async (id: string): Promise<ToolContext> => {
    const runId = (await s(id)).control.runId!;
    await run(app.db, "update runs set status='running' where id=?", runId);
    return { app, role: "assistant", runId, actor: "agent", userId: "owner", tools: null, spaces: ["personal"], spaceId: "personal" };
  };
  const done = async (id: string) => reportStage(app, item.id, id, { state: "done", note: "做完了", evidence: [(await s(id)).control.runId!] }, { actor: "assistant", runId: (await s(id)).control.runId! });
  const notices = async () => (await all<{ id: string; title: string; body: string; link: string | null; context: string }>(app.db, "select id,title,body,link,context from notifications order by rowid")).map((n) => ({ ...n, context: JSON.parse(n.context) as Record<string, unknown> }));
  return { app, item, s, ctx, done, notices };
}

describe("阶段的运行自己告诉本人的话", () => {
  it("阶段做完的结果进汇总、不带关掉事项的按钮，裸的运行 id 换成链接；接着的阶段改同一张卡", async () => {
    const t = await setup();
    await t.done("review");
    const reviewRun = (await createRun(t.app, { userId: "owner", kind: "code", spaceId: "personal", title: "评审运行" })).id;
    const said = await callTool(await t.ctx("comment"), "notify", { title: "退款改造：评审评论已发", body: `评审意见已发到合并请求，其中 4 条挡上线，等小王改。\n评审运行：${reviewRun}`, entity: "item", entity_id: t.item.id, source_refs: [] });
    expect(said.isError).not.toBe(true);
    expect(JSON.stringify(said)).toContain("不单独推");
    const [first] = await t.notices();
    expect(first.context).toMatchObject({ urgency: "later", plain: true, held: 1, entityId: t.item.id });
    expect(first.context.agentInitiated).toBeUndefined();
    // The notify tool names what it can look up first (core/notify.ts nameIds): the run goes by its title.
    expect(first.body).toBe(`评审意见已发到合并请求，其中 4 条挡上线，等小王改。\n评审运行：[评审运行](#/runs/${reviewRun})`);
    expect(first.link).toBe(`#/items/${t.item.id}/flow?stage=comment`);
    // The flow's one line in the digest; what the flow says next takes its place.
    expect((await itemFlow(t.app, t.item.id))!.card).toBe(first.id);
    // The card has nothing to "handle": only the way to the flow page.
    const card = JSON.stringify(await itemNotificationCard(t.app, { ...first.context, id: first.id, at: "", title: first.title, body: first.body, link: first.link, readAt: null, userId: "owner" } as Notification));
    expect(card).not.toContain("item:done"); expect(card).not.toContain("item:cancel"); expect(card).toContain("打开流程页");
    await t.done("comment");
    const after = await seqFilter(await t.notices(), async (n) => n.context.held === 1 && !(await one<{ read_at: string | null }>(t.app.db, "select read_at from notifications where id=?", n.id))!.read_at);
    expect(after.map((n) => n.context.view)).toEqual(["flow"]);
    // Once the flow has a card that reached the owner, a stage's word edits it instead of adding one.
    const progress = await notify(t.app, { userId: "owner", title: t.item.title, body: "**「发到合并请求」做完了**", entity: "item", entityId: t.item.id, sourceRefs: [], graceDone: true, view: "flow" }, { push: false });
    await run(t.app.db, "update notifications set context=json_set(context,'$.larkMessageId','om_card') where id=?", progress.id);
    await run(t.app.db, "update item_flows set card=? where item_id=?", progress.id, t.item.id);
    const again = await callTool(await t.ctx("final"), "notify", { title: "退款改造：小王改完了，复审通过", body: "可以合并。", entity: "item", entity_id: t.item.id, source_refs: [] });
    expect(again.isError).not.toBe(true);
    const last = (await t.notices()).at(-1)!;
    expect(last.context.replaces).toBe(progress.id);
    expect((await one<{ by: string }>(t.app.db, "select json_extract(context,'$.replacedBy') by from notifications where id=?", progress.id))!.by).toBe(last.id);
    // The flow's last stage speaks for the flow: it is not held for the digest.
    expect(last.context).toMatchObject({ plain: true, urgency: "normal" });
    expect((await itemFlow(t.app, t.item.id))!.card).toBe(last.id);
  });
  it("要本人处理的（warning、urgent）照常单独推；别的运行的 notify 不受影响", async () => {
    const t = await setup();
    await t.done("review");
    await callTool(await t.ctx("comment"), "notify", { title: "退款改造：合并顺序要你定", body: "两个合并请求改了同一个函数。", tone: "warning", entity: "item", entity_id: t.item.id, source_refs: [] });
    expect((await t.notices()).at(-1)!.context).toMatchObject({ urgency: "normal", tone: "warning", plain: true });
    expect((await t.notices()).at(-1)!.context.held).toBeUndefined();
    const other = await createRun(t.app, { userId: "owner", kind: "agent", spaceId: "personal", title: "别的事" });
    await run(t.app.db, "update runs set status='running' where id=?", other.id);
    const plain = await callTool({ app: t.app, role: "assistant", runId: other.id, actor: "agent", userId: "owner", tools: null, spaces: ["personal"], spaceId: "personal" }, "notify", { title: "发布单已建好", body: "可以去看了。" });
    expect(plain.isError).not.toBe(true);
    const n = (await t.notices()).at(-1)!;
    expect(n.context.plain).toBeUndefined(); expect(n.context.urgency).toBe("normal"); expect(n.link).toBe(`#/runs/${other.id}`);
    expect((await getRun(t.app, other.id)).status).toBe("running");
  });
  it("内部 id 不出现在给本人的文字里：运行换成链接，其余去掉，链接和网址里的不动", async () => {
    const t = await setup();
    const r = (await createRun(t.app, { userId: "owner", kind: "agent", spaceId: "personal", title: "核对" })).id;
    expect(await withoutBareIds(t.app, `已发 12 条评论。评审运行是 ${r}。`)).toBe(`已发 12 条评论。评审运行是 [运行记录](https://omem.example.test/#/runs/${r})。`);
    expect(await withoutBareIds(t.app, `事项「退款改造」（${t.item.id}）已更新`)).toBe("事项「退款改造」已更新");
    expect(await withoutBareIds(t.app, "结论见下。\n评审运行：r0mx0000000000000000")).toBe("结论见下。");
    const kept = `[看运行](https://omem.example.test/#/runs/${r}) 和 https://omem.example.test/#/runs/${r}`;
    expect(await withoutBareIds(t.app, kept)).toBe(kept);
    expect(await withoutBareIds(t.app, "没有内部 id 的一句话，r0m 也不是")).toBe("没有内部 id 的一句话，r0m 也不是");
    t.app.config.webUrl = "";
    expect(await withoutBareIds(t.app, `已发 12 条评论。\n评审运行：${r}`)).toBe("已发 12 条评论。");
  });
  it("新情况并进来重做的阶段，任务里写明给本人的结果先说因为什么、哪里变了", async () => {
    const t = await setup();
    const { reopenStage } = await import("../../../src/loops/flows/engine.ts");
    await t.done("review");
    const before = String((await getRun(t.app, (await t.s("comment")).control.runId!)).input.task);
    expect(before).toContain("给本人的结果怎么写"); expect(before).toContain("不用另外调 notify"); expect(before).not.toContain("因为上面的新情况重做");
    await reopenStage(t.app, t.item.id, "review", "小林的线上修复和这次改动改了同一个函数", [(await t.s("review")).control.runId!], { actor: "owner", userId: "owner" }, { feedback: true });
    expect(String((await getRun(t.app, (await t.s("review")).control.runId!)).input.task)).toContain("这一段是因为上面的新情况重做的");
  });
  it("还在等汇总的流程卡片被新的进展顶替时，新的也等汇总，不立刻单独推；发出去过的才改原卡", async () => {
    const t = await setup();
    await progress(t.app, t.item.id, [{ head: "「评审结论」有了初步结论", announce: true }]);
    const first = (await t.notices()).at(-1)!;
    expect(first.context).toMatchObject({ held: 1, urgency: "later", view: "flow" });
    await progress(t.app, t.item.id, [{ head: "「评审结论」做完了", announce: true }]);
    const second = (await t.notices()).at(-1)!;
    expect(second.context).toMatchObject({ held: 1, urgency: "later" }); expect(second.context.replaces).toBeUndefined();
    expect((await one<{ read_at: string | null }>(t.app.db, "select read_at from notifications where id=?", first.id))!.read_at).toBeTruthy();
    expect((await itemFlow(t.app, t.item.id))!.card).toBe(second.id);
    await run(t.app.db, "update notifications set context=json_set(json_remove(context,'$.held'),'$.larkMessageId','om_card') where id=?", second.id);
    await progress(t.app, t.item.id, [{ head: "「发到合并请求」做完了" }]);
    expect((await t.notices()).at(-1)!.context).toMatchObject({ replaces: second.id });
  });
});
