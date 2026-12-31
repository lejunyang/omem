import { afterEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { testApp } from "../../../helpers.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { decideProposal, readProposalDetail, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import { createProgressAsk } from "../../../../src/context/items/members/member-progress.ts";
import { checkDueCommitments, commitmentView } from "../../../../src/context/items/commitments/store.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
afterEach(() => {
  syncModules({});
  for (const app of apps.splice(0)) app.db.close();
});

const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const owner = { userId: "owner", runId: null };
const kind = "item-commitment";
const text = "周四把测试版交给你";
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "team", name: "项目 A" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "team", "lin", "contributor");
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('lin','work.view','space','team','allow',?,'owner')", at(0));
  const deadline = at(96);
  const item = await upsertItem(app, undefined, { title: "退款改造", kind: "line", userId: "owner", spaceId: "team", dueAt: deadline }, "user");
  const reply = async (msg: string, saidAt: string, together = false) => {
    const id = await createProgressAsk(app, item.id, "lin", "测试版到哪一步了", { nudge: "team", noCard: true, replyAt: saidAt, together });
    await answerAsk(app, id, { text: msg, by: "lin", viaMessage: true });
    const row = await one<{ id: string }>(app.db, "select id from item_changes where item_id=? and source_key=?", item.id, "ask:" + id);
    return row!.id;
  };
  const change = await reply(text, at(-4));
  const ctx: ToolContext = { app, ...owner, actor: "agent", spaces: ["team"], spaceId: "team", tools: null };
  const view = async () => commitmentView(app, await getItem(app, item.id), "owner");
  const input = { item_id: item.id, change, quote: text, promised_at: at(48), check_at: at(30) };
  const submit = (v: Record<string, unknown> = {}) => submitProposal(app, owner, { kind, input: { ...input, ...v } });
  const decide = (p: { ref: { id: string; kind: string }; version: string }, action: "adopt" | "undo" = "adopt") =>
    decideProposal(app, owner, p.ref, { action, version: p.version, note: "" });
  return { app, item, ctx, reply, view, input, submit, decide };
}

it("成员原话和提议版本都要核实，确认后只安排一次只读复查。正式截止不变，没答复不代表已完成", async () => {
  const { app, item, ctx, view, input, decide, submit } = await setup();
  const answer = (await view())!.answers[0];
  expect(answer.member).toBe("lin");
  expect(answer.saidAt < answer.receivedAt).toBe(true);
  const seen = await callTool(ctx, "read_item", { item_id: item.id });
  expect(JSON.parse(seen.text).commitments.answers[0]).toMatchObject({ change: input.change, text });
  const made = await callTool(ctx, "propose_item_commitment", input);
  expect(made.isError, made.text).toBe(false);
  const detail = await readProposalDetail(app, owner, { kind, id: JSON.parse(made.text).id });
  expect(detail.diff.some(d => d.after?.includes(text))).toBe(true);
  expect(JSON.stringify(detail.proposal.change)).not.toContain(text);
  expect((await view())?.current).toHaveLength(0);
  await expect(submit()).rejects.toThrow("已经记录");
  const adopted = await decide(detail.proposal);
  expect(adopted.state).toBe("applied");
  expect((await view())!.current).toMatchObject([{ promised: input.promised_at, checkAt: input.check_at, state: "waiting" }]);
  await expect(submit()).rejects.toThrow("已经确认");
  const pick = { kind: "items", key: input.change, fields: ["promiser", "promise", "review", "promiseState"] };
  const fields = async (options: Partial<ToolContext> = {}) =>
    JSON.parse((await callTool({ ...ctx, ...options }, "read_item", { item_id: item.id, pick })).text);
  const current = (await fields()).records[0];
  expect(current.values).toContainEqual(expect.objectContaining({ field: "promise", key: input.change, value: input.promised_at,
    confirmedBy: "owner", state: "reported", evidence: "item:" + item.id + "#change=" + input.change }));
  expect((await fields({ boardAccess: "read" })).records).toEqual([]);
  expect((await getItem(app, item.id)).dueAt).toBe(item.dueAt);
  const { holdingProgress } = await import("../../../../src/context/items/commitments/store.ts");
  expect(await holdingProgress(app, item, "lin", new Date(at(25)))).toBe(true);
  expect(await holdingProgress(app, item, "other", new Date(at(25)))).toBe(false);
  const counts = async () => (await one<{ n: number }>(app.db, "select count(*) n from asks"))!.n;
  const before = await counts();
  await checkDueCommitments(app, new Date(at(29)));
  expect((await view())!.current[0].state).toBe("waiting");
  await checkDueCommitments(app, new Date(at(31)));
  await checkDueCommitments(app, new Date(at(32)));
  expect((await view())!.current[0].state).toBe("review");
  expect(await holdingProgress(app, item, "lin", new Date(at(32)))).toBe(false);
  expect((await fields()).records[0].revision).not.toBe(current.revision);
  expect(await all(app.db, "select id from item_events where kind='commitment-review'")).toHaveLength(1);
  expect(await counts()).toBe(before);
  expect((await getItem(app, item.id)).status).toBe("open");
  await decide(adopted, "undo");
  expect((await view())!.current).toHaveLength(0);
});

it("日精度不猜时刻。跨空间、认领他人阶段、含糊答复、伪造原话和他人确认都不生效", async () => {
  const { app, item, ctx, input, view, submit, reply, decide } = await setup();
  expect((await callTool({ ...ctx, writable: [] }, "propose_item_commitment", input)).isError).toBe(true);
  await expect(submit({ stage: "test" })).rejects.toThrow("阶段");
  await expect(submit({ quote: "周五上线" })).rejects.toThrow("原话");
  await expect(submit({ change: await reply(text, at(-2), true) })).rejects.toThrow("答复");
  await expect(submit({ check_at: at(-24) })).rejects.toThrow("早于");
  const day = at(48).slice(0, 10);
  const p = await submit({ promised_at: day, check_at: undefined });
  await expect(readProposalDetail(app, { userId: "lin", runId: null }, p.ref)).rejects.toMatchObject({ status: 404 });
  await decide(p);
  expect((await view())!.current[0]).toMatchObject({ promised: day, checkAt: null, state: "waiting" });
  expect(await commitmentView(app, item, "lin")).toBeUndefined();
});

it("迟到答复不覆盖新承诺，同一修订的两个确认只能采用一个。提前收到新进展就只提示核对", async () => {
  const { app, reply, view, submit, decide } = await setup();
  const first = await submit(), other = await submit({ promised_at: at(50) });
  await decide(first);
  await expect(decide(other)).rejects.toThrow("更新");
  const change = await reply("改到周五交付", at(-2));
  await decide(await submit({ change, quote: "改到周五交付", promised_at: at(60) }));
  expect((await view())!.current).toHaveLength(1);
  await expect(submit({ change: await reply(text, at(-8)) })).rejects.toThrow("迟到");
  await reply("已给出结果，请查收", at(-1));
  expect((await view())!.current[0].state).toBe("updated");
  await checkDueCommitments(app, new Date(at(31)));
  expect((await view())!.current[0].state).toBe("updated");
  expect(await all(app.db, "select id from item_changes where commitment_check is not null")).toHaveLength(0);
});

it("答复收回、日期修改、成员失权、停用、结束后重开均不能沿用原确认", async () => {
  const { app, item, input, view, submit, decide } = await setup();
  const stale = await submit();
  await upsertItem(app, item.id, { dueAt: at(80) }, "user");
  await expect(decide(stale)).rejects.toThrow("变化");
  const p = await submit({ check_at: at(33) });
  await decide(p);
  syncModules({ context: { disabled: ["lines"] } });
  expect(await view()).toBeUndefined();
  syncModules({});
  await run(app.db, "update item_changes set noise=1 where id=?", input.change);
  await checkDueCommitments(app, new Date(at(35)));
  expect((await view())?.current ?? []).toHaveLength(0);
  await run(app.db, "update item_changes set noise=0 where id=?", input.change);
  expect((await view())?.current ?? []).toHaveLength(0);
  await decide(await submit({ check_at: at(36) }));
  await upsertItem(app, item.id, { status: "done" }, "user");
  await upsertItem(app, item.id, { status: "open" }, "user");
  expect((await view())?.current ?? []).toHaveLength(0);
  await run(app.db, "update users set disabled_at=? where id='lin'", at(0));
  expect((await view())?.answers ?? []).toHaveLength(0);
});

it("补采的旧话挤出最近一页，也不能把已经收到的新进展说成没答", async () => {
  const { submit, reply, view, decide } = await setup();
  const plan = await submit();
  await reply("我发出样例了", at(-1));
  for (let i = 0; i < 13; i++) await reply("之前的答复 " + i, at(-9 - i));
  expect((await view())!.answers.some(a => a.text === "我发出样例了")).toBe(false);
  await decide(plan);
  expect((await view())!.current[0].state).toBe("updated");
});

it("承诺只跟这次指派。交给其他人再交回不能接续旧提议，交还后也不会复用旧复查", async () => {
  const { app, item, submit, decide, view } = await setup();
  const { saveFlow } = await import("../../../../src/loops/flows/definitions.ts");
  const { startFlow } = await import("../../../../src/loops/flows/engine.ts");
  const { changeStage } = await import("../../../../src/loops/flows/store.ts");
  const actor = { actor: "owner", userId: "owner" };
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('lin','items.view','space','team','allow',?,'owner')", at(0));
  await saveFlow(app, JSON.stringify({ id: "case", name: "核对", stages: [{ id: "check", name: "核对", by: { person: "lin" } }] }), "user");
  await startFlow(app, item.id, "case", actor);
  const stage = { stage: "check" };
  const p = await submit(stage);
  const reassign = (assignee: string) => changeStage(app, item.id, "check", "doing", { assignee }, actor, "重新指派");
  await reassign("owner");
  await reassign("lin");
  await expect(decide(p)).rejects.toThrow("指派");
  await decide(await submit(stage));
  expect((await view())!.current[0].stage).toBe("核对");
  await reassign("owner");
  await checkDueCommitments(app, new Date(at(35)));
  expect((await view())?.current ?? []).toHaveLength(0);
  expect(await all(app.db, "select id from item_events where kind='commitment-review'")).toHaveLength(0);
});
