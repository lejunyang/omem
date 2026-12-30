import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { removeMember } from "../../../../src/core/users.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { answerAsk, conversationOfRun, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { getItem } from "../../../../src/context/items/store.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { pmoState } from "../../../../src/context/items/tracking/pmo.ts";
import { itemFlow } from "../../../../src/loops/flows/store.ts";
import { sweepTickets } from "../../../../src/loops/flows/requests/tickets.ts";
import { canOfferRequest, itemActionAllowed, itemPermit, requestPermit } from "../../../../src/loops/flows/requests/policy.ts";
import { created, signIn } from "../../../fixtures/demo-delivery.ts";
import { card, items, pending, propose, requestTurn, setup, submit, teardown, tickets, work } from "./request-fixture.ts";

let app: App;
beforeEach(async () => { app = await setup({ enablePmo: false }); });
afterEach(() => teardown(app));
const choose = (mode: "off" | "observe" | "assist", allow = false, conversations?: string[]) =>
  saveTracking(app, "team", "owner", { pmo: { mode, tickets: allow, conversations } });

it("老空间已有级别仍默认关闭，观察不发卡。协助按话题、目标空间、设备和动作生效", async () => {
  const ctx = await requestTurn(app, "wang");
  const offer = () => canOfferRequest(app, ctx.userId, ctx.runId);
  expect(await pmoState(app, "team")).toMatchObject({ mode: "off", enabled: false });
  expect(await offer()).toBe(false);
  await expect(saveTracking(app, "team", "wang", { pmo: { mode: "assist" } })).rejects.toMatchObject({ status: 403 });
  await choose("observe");
  expect((await propose(app, "wang", { tier: "none" })).text).toContain("观察模式");
  expect(await pending(app, "request-accept")).toEqual([]);
  expect(await offer()).toBe(false);
  const conversation = (await conversationOfRun(app, ctx.runId))!;
  await choose("assist", false, [conversation]);
  expect(await offer()).toBe(true);
  expect((await propose(app, "wang", { tier: "none" }, {}, "oc_other")).isError).toBe(true);
  await createSpace(app, { id: "another", name: "项目 B", kind: "project" });
  await updateSpace(app, "another", { settings: (await getSpace(app, "team")).settings });
  expect(await pmoState(app, "another")).toMatchObject({ mode: "assist", here: false, enabled: false });
  await expect(requestPermit(app, ctx.runId, "another")).rejects.toMatchObject({ status: 409 });
  expect((await propose(app, "wang")).text).toContain("本地交付");
  expect(await pending(app, "request-accept")).toEqual([]);
  expect((await propose(app, "wang", { tier: "none" })).isError).toBe(false);
  const ask = await card(app);
  for (const label of ["目标空间", "项目 A", "负责人", "需要确认", "不代建外部单据"]) expect(ask.question).toContain(label);
  await submit(app, ask);
  await work(app);
  expect(await items(app)).toHaveLength(1);
  expect(await tickets(app)).toEqual([]);
  const item = await getItem(app, (await items(app))[0]!.id);
  const pmo = await itemPermit(app, item.id);
  expect(await itemActionAllowed(app, item, false, { pmo })).toBe(true);
  expect(await itemActionAllowed(app, item, false, { pmo: { ...pmo, conversationId: "another" } })).toBe(false);
  expect(await itemActionAllowed(app, item, false, {})).toBe(false);
  await removeMember(app, "team", "wang");
  expect(await itemActionAllowed(app, item)).toBe(false);
});

it("换人确认后，只有提出人能从原会话撤回，最初的卡号也能找到当前卡", async () => {
  await choose("assist", true);
  await signIn(app, "wang");
  await propose(app, "wang", { tier: "normal", owner: "lin" });
  const first = await card(app);
  await submit(app, first);
  const second = await card(app);
  expect(second.userId).toBe("lin");
  const withdraw = async (user: string, chat?: string) => callTool(await requestTurn(app, user, {}, chat), "withdraw_ask", { ask_id: first.id });
  expect((await withdraw("lin")).isError).toBe(true);
  expect((await withdraw("wang", "oc_other")).isError).toBe(true);
  expect((await getAsk(app, second.id)).status).toBe("pending");
  const result = await withdraw("wang");
  expect(result.text).toContain("已撤回需求");
  expect((await getAsk(app, second.id)).status).toBe("cancelled");
  await expect(answerAsk(app, second.id, { by: "lin", choice: 0 })).rejects.toThrow();
  expect(await items(app)).toEqual([]);
});

it("停用即时撤卡，重新开启不恢复旧决定，权限撤销也不受理", async () => {
  await choose("assist");
  await propose(app, "wang", { tier: "none" });
  const ask = await card(app);
  await choose("off");
  expect(await getAsk(app, ask.id)).toMatchObject({ status: "cancelled", lapsed: expect.stringContaining("已变化") });
  await choose("assist");
  // Simulate an outstanding card on a device that did not see the cancellation.
  await run(app.db, "update asks set status='pending' where id=?", ask.id);
  await expect(submit(app, ask)).rejects.toThrow(/失效|变化/);
  await propose(app, "wang", { tier: "none", title: "另一次交付", owner: "lin" });
  const next = (await pending(app, "request-accept")).find(x => x.id !== ask.id)!;
  await removeMember(app, "team", "lin");
  await expect(submit(app, next)).rejects.toThrow(/权限/);
  expect(await items(app)).toEqual([]);
  expect(await work(app)).toBe(0);
});

it("确认后停用再开启，已受理事项留存，原队列及定时重试都不能开始流程或建单", async () => {
  await choose("assist", true);
  await signIn(app, "wang");
  await propose(app, "wang");
  await submit(app, await card(app));
  const [item] = await items(app);
  await choose("observe");
  await choose("assist", true);
  await work(app);
  await sweepTickets(app);
  expect(await work(app)).toBe(0);
  expect(await items(app)).toEqual([item]);
  expect(await itemFlow(app, item.id)).toBeFalsy();
  expect(created(app)).toEqual([]);
  expect(await one(app.db, "select 1 from item_tickets where state='calling'")).toBeUndefined();
});

it("受理的本地工作在停用再开启之后，不自动确认和复查原承诺", async () => {
  await choose("assist");
  await propose(app, "wang", { tier: "none" });
  await submit(app, await card(app));
  const [item] = await items(app);
  const { createProgressAsk } = await import("../../../../src/context/items/members/member-progress.ts");
  const { submitProposal, decideProposal } = await import("../../../../src/kernel/proposals/service.ts");
  const { commitmentView, checkDueCommitments } = await import("../../../../src/context/items/commitments/store.ts");
  const target = await getItem(app, item.id);
  const id = await createProgressAsk(app, item.id, "lin", "何时可以看？", { nudge: "team", noCard: true });
  const quote = "明天下午给你看样例";
  await answerAsk(app, id, { by: "lin", text: quote });
  const view = () => commitmentView(app, target, target.userId);
  const caller = { userId: target.userId, runId: null };
  const input = { item_id: item.id, change: (await view())!.answers[0].change, quote, promised_at: new Date(Date.now() + 86400000).toISOString() };
  const p = await submitProposal(app, caller, { kind: "item-commitment", input });
  await decideProposal(app, caller, p.ref, { action: "adopt", version: p.version, note: "" });
  const p2 = await submitProposal(app, caller, { kind: "item-commitment", input: { ...input, check_at: new Date(Date.now() + 3600000).toISOString() } });
  await choose("observe");
  await choose("assist");
  await expect(decideProposal(app, caller, p2.ref, { action: "adopt", version: p2.version, note: "" })).rejects.toThrow();
  await checkDueCommitments(app, new Date(Date.now() + 90000000));
  expect((await view())!.current).toEqual([]);
  expect(await one(app.db, "select 1 from item_events where kind='commitment-review'")).toBeUndefined();
});
