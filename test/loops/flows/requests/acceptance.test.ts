import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { reviewers } from "../../../../src/loops/flows/requests/reviewers.ts";
import type { App } from "../../../../src/core/app.ts";
import { removeMember } from "../../../../src/core/users.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { trackingOverview } from "../../../../src/context/items/tracking/overview.ts";
import { readObjects } from "../../../../src/kernel/modules/context-reads.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { getStage, itemFlow } from "../../../../src/loops/flows/store.ts";
import { advance, ownerAction, recordStage, reportStage } from "../../../../src/loops/flows/engine.ts";
import { parseFlow, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { noteAcceptance } from "../../../../src/loops/flows/requests/finish.ts";
import { yaml } from "../team/team-fixture.ts";
import { sweepTickets } from "../../../../src/loops/flows/requests/tickets.ts";
import { created, signIn } from "../../../fixtures/demo-delivery.ts";
import { TWEAK, card, items, pending, propose, requestTurn, setup, submit, teardown, tickets, work } from "./request-fixture.ts";

const assignment = "request-acceptance";
const approval = { independent: true, role: "reviewers" };
const review = { id: "accept", name: "业务验收", by: "wait", acceptance: approval };
let app: App;
beforeEach(async () => { app = await setup(); });
afterEach(() => teardown(app));

async function start(stages: object[] = [review]) {
  await saveFlow(app, yaml("plain", stages), "owner");
  const r = await propose(app, "wang", { tier: "none" });
  expect(r.isError, r.text).toBe(false);
  const ask = await card(app);
  expect(ask.question).toContain("指定本次验收人");
  await submit(app, ask);
  const [item] = await items(app);
  await work(app);
  expect(await tickets(app)).toEqual([]);
  return item.id;
}
const assign = (reviewer = "lin", version = "第 2 版，按清单核对") =>
  card(app, assignment, "wang").then(ask => submit(app, ask, { reviewer, version }));
const decide = async (choice = 0) => answerAsk(app, (await card(app, assignment, "lin")).id, { choice, by: "lin" });

it("本地流程可显式选用，不能把独立验收交给机器、条件、信号或日常代办", () => {
  const f = parseFlow(readFileSync("flows/library/local-delivery.yaml", "utf8"));
  expect(f.stages.at(-1)).toMatchObject({ fixed: true, acceptance: { independent: true } });
  for (const option of [{ by: "owner" }, { by: { run: {} } }, { done: "confirm" }, { when: "需要时" }, { gate: "confirm" }])
    expect(() => parseFlow(yaml("plain", [{ ...review, ...option }]))).toThrow(/独立验收/);
});

it("独立验收不能回落、代点、跳过或由阶段汇报顶替。没有发布单也只准备一份验收回执", async () => {
  const id = await start();
  const initial = await card(app, assignment, "wang");
  expect(initial.question).toContain("人选未定");
  expect((await getStage(app, id, "accept")).assignee).toBeNull();
  await expect(assign("wang")).rejects.toThrow("独立验收人");
  expect((await getAsk(app, initial.id)).status).toBe("pending");
  await assign();
  const check = await card(app, assignment, "lin");
  expect(check.question).toContain("第 2 版");
  await advance(app, id);
  expect((await card(app, assignment, "lin")).id).toBe(check.id);
  for (const user of ["owner", "wang", "lin"]) {
    await expect(ownerAction(app, id, "accept", "done", "直接通过", user)).rejects.toThrow("独立验收");
    await expect(ownerAction(app, id, "accept", "skip", "跳过", user)).rejects.toThrow("独立验收");
  }
  await expect(reportStage(app, id, "accept", { state: "done", note: "完成" }, { actor: "agent" })).rejects.toThrow("独立验收");
  await expect(recordStage(app, id, "accept", "补录", [], "wang")).rejects.toThrow("独立验收");
  await expect(answerAsk(app, check.id, { choice: 0, by: "owner" })).rejects.toThrow();
  await expect(answerAsk(app, check.id, { text: "再等等", by: "lin" })).rejects.toThrow("明确选择");
  await decide();
  expect((await itemFlow(app, id))?.endedAt).toBeTruthy();
  const stage = await getStage(app, id, "accept");
  expect(stage).toMatchObject({ state: "done", assignee: null, control: { acceptance: {
    assignedBy: "wang", reviewer: "lin", version: "第 2 版，按清单核对", status: "passed", decision: check.id,
  } } });
  const [detail] = await readObjects({ app, spaces: ["team"], readers: ["wang", "lin"], via: { tool: "read_item" } },
    [{ kind: "flows", where: { ref: "item:" + id }, key: "accept", fields: ["acceptance", "reviewer", "deliverable"] }]);
  const { previewTopic } = await import("../../../../src/context/topics/preview.ts");
  const { sample } = await previewTopic({ app, viewer: "wang", readers: ["wang"], space: "team", private: true },
    { scope: "space", space: "team", template: "delivery" });
  const confirmed = sample?.rows.find(r => r.ref === "item:" + id);
  expect(confirmed?.values).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: "flows.acceptance", key: "accept", confirmedBy: "lin", value: "passed" }),
    expect.objectContaining({ field: "flows.reviewer", key: "accept", value: "lin" }),
    expect.objectContaining({ field: "flows.deliverable", key: "accept", value: "第 2 版，按清单核对" }),
  ]));
  expect(detail.records[0].values).toContainEqual(expect.objectContaining({ field: "acceptance", confirmedBy: "lin", value: "passed", key: "accept" }));
  expect((await trackingOverview(app, "team", "wang")).rows[0].request?.reviews).toMatchObject([{ status: "passed", reviewer: { id: "lin" } }]);
  await noteAcceptance(app, await getItem(app, id), "accept", stage.control.acceptance!);
  const receipt = await card(app, "request-tell", "owner");
  expect(receipt.question).toContain("已通过业务验收");
  expect(receipt.question).not.toMatch(/已上线|第 2 版|小林/);
  expect((await itemEvents(app, id)).filter(e => e.kind === "request-told")).toHaveLength(1);
  expect(await pending(app, "request-finish")).toEqual([]);
  await ownerAction(app, id, "accept", "reopen", "新版待验收", "wang");
  await expect(answerAsk(app, receipt.id, { choice: 0, by: "owner" })).rejects.toThrow("验收结果已变化");
});

it("拒绝后只阻塞验收，重开本轮可重派，版本或权限变化不能沿用旧卡", async () => {
  const id = await start();
  await assign();
  await decide(1);
  expect((await card(app, "request-tell", "owner")).question).toContain("未通过");
  expect((await getStage(app, id, "accept")).state).toBe("blocked");
  await ownerAction(app, id, "accept", "reopen", "改后复核", "wang");
  await assign("lin", "第 3 版");
  const stale = await card(app, assignment, "lin");
  await upsertItem(app, id, { detail: "完成条件已变" }, "user");
  const screen = (await trackingOverview(app, "team", "wang")).rows[0].request;
  expect(screen?.reviews).toMatchObject([{ status: "stale", reviewer: null }]);
  expect(screen?.current[0].assignee).toBeNull();
  await expect(decide()).rejects.toThrow("已变化");
  await advance(app, id);
  expect((await getAsk(app, stale.id)).status).not.toBe("pending");
  await assign("lin", "第 4 版");
  await removeMember(app, "team", "lin");
  await expect(decide()).rejects.toThrow();
  await advance(app, id);
  expect(await pending(app, assignment, "wang")).toHaveLength(1);
  expect((await getStage(app, id, "accept")).control.acceptance?.status).toBe("assign");
});

it("上游重新交付收回验收卡。停用受理后不再决定或通知", async () => {
  const id = await start([{ id: "prepare", name: "交付", by: "owner" }, review]);
  await ownerAction(app, id, "prepare", "done", "已交第 1 版", "wang");
  await assign();
  const old = await card(app, assignment, "lin");
  await ownerAction(app, id, "prepare", "reopen", "交付变化", "wang");
  expect((await getAsk(app, old.id)).status).not.toBe("pending");
  expect(await pending(app, assignment)).toHaveLength(0);
  await ownerAction(app, id, "prepare", "done", "已交第 3 版", "wang");
  await assign("lin", "第三版");
  const check = await card(app, assignment, "lin");
  await saveTracking(app, "team", "owner", { pmo: { mode: "off", tickets: false } });
  await expect(answerAsk(app, check.id, { choice: 0, by: "lin" })).rejects.toThrow();
  expect(await pending(app, "request-tell")).toEqual([]);
});

it("同一版被点两次只接一次，原话题回执须本人另外确认。验收人不能据此代发", async () => {
  const id = await start();
  await assign();
  const check = await card(app, assignment, "lin");
  const both = await Promise.allSettled([0, 1].map(() => answerAsk(app, check.id, { choice: 0, by: "lin" })));
  expect(both.filter(a => a.status === "fulfilled")).toHaveLength(1);
  const tell = await card(app, "request-tell", "owner");
  const { registerChannel } = await import("../../../../src/kernel/channels/registry.ts");
  const sent: unknown[] = [];
  const off = registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, direct: () => null, send: async (to: unknown, text: string) => {
    sent.push([to, text]); return { channel: "lark", chatId: "oc_req", messageId: "om_out" };
  } } as never);
  try {
    await expect(answerAsk(app, tell.id, { choice: 0, by: "lin" })).rejects.toThrow();
    expect(sent).toEqual([]);
    await answerAsk(app, tell.id, { choice: 0, by: "owner" });
    await expect(answerAsk(app, tell.id, { choice: 0, by: "owner" })).rejects.toThrow();
    expect(sent).toMatchObject([[{ chatId: "oc_req", replyTo: expect.stringMatching(/^om_/) }, expect.stringContaining("已通过业务验收")]]);
    expect((await getStage(app, id, "accept")).control.acceptance?.status).toBe("passed");
  } finally { off(); }
});

it("指派名单里排了上游承担人，也不能沿用他独立验收", async () => {
  const id = await start([{ id: "make", name: "整理交付", by: { person: "lin" } }, review]);
  await ownerAction(app, id, "make", "done", "交付第 1 版", "lin");
  await saveTracking(app, "team", "owner", { roles: [{ id: "reviewers", label: "验收人", who: "lin" }] });
  const hints = await reviewers({ app, readers: ["wang"], spaces: null }, { item: id, history: true });
  expect(hints).toMatchObject({ current: { status: "assign" }, history: [] });
  expect(JSON.stringify(hints)).not.toContain("小林");
  await expect(assign()).rejects.toThrow("上游");
  expect(await pending(app, assignment, "wang")).toHaveLength(1);
});

it("确认前后修改独立验收步骤都要重新授权", async () => {
  await saveFlow(app, yaml("plain", [review]), "owner");
  await propose(app, "wang", { tier: "none" });
  const first = await card(app);
  await saveFlow(app, yaml("plain", [{ ...review, note: "变更要求" }]), "owner");
  await submit(app, first);
  expect(await items(app)).toHaveLength(0);
  const second = await card(app);
  expect(second.id).not.toBe(first.id);
  await submit(app, second);
  await saveFlow(app, yaml("plain", [{ id: "work", name: "直接交付", by: "wait" }]), "owner");
  await work(app);
  const id = (await items(app))[0].id;
  expect(await itemFlow(app, id)).toBeNull();
  expect((await itemEvents(app, id)).some(e => e.text.includes("原确认失效"))).toBe(true);
});

it("票据还在排队时验收版本变化，后续轮询也不补建", async () => {
  await signIn(app, "wang");
  await saveFlow(app, yaml("tweak", [...TWEAK, review]), "owner");
  await propose(app, "wang");
  await submit(app, await card(app));
  await saveFlow(app, yaml("tweak", TWEAK), "owner");
  await work(app);
  await sweepTickets(app);
  expect(await work(app)).toBe(0);
  expect(created(app)).toEqual([]);
  expect((await tickets(app)).map(t => t.state)).toEqual(["declined", "declined"]);
});

it("需要人选时才读同话题同阶段的验收决定。轮值和历史都不改变指派，失去权限就不再推荐", async () => {
  const first = await start();
  await assign();
  await decide();
  const more = async (title: string, chat = "oc_req") => {
    const answer = await propose(app, "wang", { title, another: true, tier: "none" }, {}, chat);
    expect(answer.isError, answer.text).toBe(false);
    await submit(app, await card(app));
    await work(app);
    const item = (await items(app)).find(i => i.title === title);
    return item!.id;
  };
  const other = await more("交付另一个模块", "oc_other");
  await assign();
  await decide(1);
  const item = await more("导出第二版");
  const overview = () => trackingOverview(app, "team", "wang").then(b => b.rows.find(r => r.item.id === item)?.request);
  expect((await overview())?.inspectionVersion).toEqual(expect.any(String));
  const ctx = await requestTurn(app, "wang");
  const get = (history?: boolean) => callTool(ctx, "read_acceptance", { item, history });
  const original = await card(app, assignment, "wang");
  const brief = await get();
  expect(brief.isError, brief.text).toBe(false);
  expect(brief.text).not.toContain(first);
  const answer = await get(true);
  expect(answer.isError, answer.text).toBe(false);
  expect(JSON.parse(answer.text)).toMatchObject({ current: { status: "assign" }, history: [
    { person: { id: "lin" }, item: first, outcome: "passed", evidence: expect.stringContaining("stage=accept") },
  ] });
  expect(answer.text).not.toContain(other);
  expect((await card(app, assignment, "wang")).id).toBe(original.id);
  expect((await getStage(app, item, "accept")).assignee).toBeNull();
  const elsewhere = await requestTurn(app, "wang", {}, "oc_other");
  expect((await callTool(elsewhere, "read_acceptance", { item })).isError).toBe(true);
  expect((await callTool({ ...ctx, spaces: ["elsewhere"] }, "read_acceptance", { item })).isError).toBe(true);
  await expect(reviewers({ app, readers: ["wang", "missing"], spaces: null }, { item })).rejects.toMatchObject({ status: 404 });
  await assign();
  await saveTracking(app, "team", "owner", { roles: [{ id: "reviewers", label: "验收人", who: "owner" }] });
  expect(JSON.parse((await get()).text)).toMatchObject({ current: { status: "review", person: { id: "lin" }, assignedBy: "wang" },
    rotation: { person: { id: "owner" } }, next: expect.stringContaining("沿用本轮指派") });
  await removeMember(app, "team", "lin");
  const stale = await get(true);
  expect(JSON.parse(stale.text).current).toMatchObject({ status: "stale" });
  expect(stale.text).not.toContain("小林");
  await advance(app, item);
  expect(JSON.parse((await get(true)).text).history).toEqual([]);
  await saveTracking(app, "team", "owner", { pmo: { mode: "off", tickets: false } });
  expect((await get()).isError).toBe(true);
  expect((await overview())?.inspectionVersion).toBeUndefined();
});

it("查询显式选择的团队职责，标出期限和冲突。修订不符、角色不符或凭据撤回时不用旧值", async () => {
  const item = await start();
  const { signedIn } = await import("../../../../src/context/topics/access.ts");
  const { previewTopic } = await import("../../../../src/context/topics/preview.ts");
  const { proposeTopic } = await import("../../../../src/context/topics/proposal.ts");
  const { previewFacts } = await import("../../../../src/context/topics/records/change.ts");
  const { proposeFacts } = await import("../../../../src/context/topics/records/proposal.ts");
  const { readTopic } = await import("../../../../src/context/topics/read.ts");
  const { current } = await import("../../../../src/context/topics/store.ts");
  const { decideProposal } = await import("../../../../src/kernel/proposals/service.ts");
  const { upsertSource } = await import("../../../../src/context/sources/store.ts");
  const { setVisibility } = await import("../../../../src/kernel/identity/visibility.ts");
  const space = "team", view = signedIn(app, space, "owner");
  const draft = { name: "分工", question: "谁来验收？", root: "records" as const,
    model: { id: "module", identity: "code", label: "模块", fields: [
      { id: "code", label: "标识", meaning: "模块编号", type: "text" as const },
      { id: "review", label: "验收", meaning: "本月验收负责人", type: "person" as const, role: "reviewers" },
      { id: "release", label: "发布", meaning: "本月发布负责人", type: "person" as const, role: "release" },
    ] }, columns: ["code", "review", "release"].map(k => ({ field: "records." + k })) };
  const change = { space, scope: "space" as const, draft };
  const adopt = (p: { id: string; kind: string; version: string }) => decideProposal(app,
    { userId: "owner", runId: null }, { id: p.id, kind: p.kind }, { version: p.version, action: "adopt" });
  const { plan } = await previewTopic(view, change);
  const saved = await adopt(await proposeTopic(view, { ...change, seal: plan.seal }, null));
  const head = await current(view, saved.resultRefs[0].slice(6).split("@")[0]);
  const doc = await upsertSource(app, { spaceId: space, uri: "note:roster", kind: "note", title: "业务分工", text: "export\n小林\nmember:owner" });
  const fact = (field: string, n: number, quote: string, target?: string) =>
    ({ field, source: { ref: `src:${doc.id}#L${n}`, quote, target } });
  const input = { space, topic: head.id, revision: head.revision, from: "2024-01-01", changes: [
    fact("code", 1, "export"), fact("review", 3, "member:owner", "member:owner"), fact("release", 3, "member:owner", "member:owner"),
  ] };
  await adopt(await proposeFacts(view, { ...input, seal: (await previewFacts(view, input)).seal }, null));
  const [first] = (await readTopic(view, { space, topic: head.id })).rows;
  const replace = { ...input, record: first.ref, base: first.origins[0].revision, from: "2025-01-01", until: "2099-01-01", changes: [
    { ...fact("review", 2, "小林", "member:lin"), replaces: [first.values.find(v => v.field === "records.review")!.key!] },
  ] };
  await adopt(await proposeFacts(view, { ...replace, seal: (await previewFacts(view, replace)).seal }, null));
  const [row] = (await readTopic(view, { space, topic: head.id })).rows;
  const duty = { topic: head.id, ref: row.ref, base: head.revision, field: "review" };
  const load = async (patch = {}, tools: ReadonlySet<string> | null = null) =>
    reviewers({ app, readers: ["owner"], spaces: [space], tools }, { item, duty: { ...duty, ...patch } });
  expect(await load()).toMatchObject({ current: { status: "assign" },
    duty: { state: "recorded", person: { id: "lin" }, until: expect.any(String), confirmedBy: "owner", evidence: `src:${doc.id}#L2` } });
  for (const other of [{ field: "release" }, { base: "old" }])
    expect(await load(other)).toMatchObject({ duty: { state: "unverified" } });
  expect(await load({}, new Set(["read_topic"]))).toMatchObject({ duty: { state: "unverified" } });
  const conflict = { ...input, from: "2026-01-01", record: row.ref, base: row.origins[0].revision, changes: [fact("review", 3, "member:owner", "member:owner")] };
  await adopt(await proposeFacts(view, { ...conflict, seal: (await previewFacts(view, conflict)).seal }, null));
  expect(await load()).toMatchObject({ duty: { state: "conflict" }, next: expect.stringContaining("冲突") });
  await setVisibility(app, doc.id, "restricted", []);
  expect(await load()).toMatchObject({ duty: { state: "unverified" } });
  expect((await getStage(app, item, "accept")).assignee).toBeNull();
});
