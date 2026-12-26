import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";
import { all, one, run, setKv } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { holdForRun, markDown, releaseRun } from "../../../../src/kernel/agent/backends/capacity.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { checkPolicyCapacity, policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { QUIET_MS, reportAiTimeout, RING_MS, sweepAiWaits, UPDATE_MS } from "../../../../src/kernel/agent/prompt/ai-wait-notice.ts";
import { createRun, getRun, queueReason, ResumeRunAt, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { addNotificationSink, listNotifications, markPushed, type Notification } from "../../../../src/kernel/asks/notify.ts";

const undo: (() => void)[] = [];
afterEach(() => { for (const f of undo.splice(0)) f(); });

const AI = "ai:writer · gpt-6.2-sol";
async function setup() {
  const app = await testApp();
  const sent: Notification[] = [];
  undo.push(addNotificationSink(n => { sent.push(n); }), () => app.db.close());
  const profile = { id: "writer", name: "写手", command: process.execPath, args: [], mode: "exec", model: "gpt-6.2-sol", accountIsolation: "home" } as unknown as AgentProfile;
  app.config.agents.profiles.push(profile);
  app.config.agents.policy = policySchema.parse({ classes: { writing: { use: [AI], strict: true } } });
  let n = 0;
  const timeout = async (at: number, over: { userId?: string; use?: string[]; classId?: "writing" | "routine" } = {}) => {
    const userId = over.userId ?? "owner";
    const r = await createRun(app, { userId, kind: "ingest", title: `写第 ${++n} 页` });
    await reportAiTimeout(app, { classId: over.classId ?? "writing", use: over.use ?? [AI] }, r.id, userId, at);
    return r;
  };
  const shown = (userId = "owner") => listNotifications(app, userId);
  // What a channel does with it: a new message for one that replaces nothing, an edit otherwise.
  const rings = () => sent.filter(x => !x.replaces).length;
  return { app, profile, timeout, shown, rings, sent };
}
const T = Date.parse("2026-12-24T06:00:00Z"), MIN = 60_000;

it("日常整理只差空位时超过时限还在等，有空位才继续，不重复通知", async () => {
  const { app, profile, shown } = await setup();
  app.config.agents.policy = policySchema.parse({ classes: { routine: { strict: true, deny: ["model:gemini"] } } });
  app.config.agents.capacity.perModel = 1;
  app.config.agents.queueTimeoutMinutes = 5;
  const r = await createRun(app, { userId: "owner", kind: "ingest", title: "整理材料" });
  const check = () => checkPolicyCapacity(app, policyScope(app, r.kind)!, [profile], "owner", r.id, false);
  holdForRun(app, profile, "busy");
  undo.push(() => releaseRun("busy"));
  // 包括升级前按旧规则已经等到期的那次。
  await setRunOutput(app, r.id, { aiPolicyWaitUntil: Date.now() - 1 });
  await expect(check()).rejects.toBeInstanceOf(ResumeRunAt);
  const first = await getRun(app, r.id);
  expect(first.output.aiPolicyWaitUntil).toBeNull();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Number(first.output.aiPolicyWaitSince) + 12 * MIN);
  undo.push(() => clock.mockRestore());
  await expect(check()).rejects.toMatchObject({ at: new Date(Date.now() + 30_000).toISOString() });
  await run(app.db, "update runs set not_before=? where id=?", new Date(Date.now() + 30_000).toISOString(), r.id);
  expect(await queueReason(app, first)).toContain("空位");
  expect((await runEvents(app, r.id)).filter(e => e.type === "status")).toHaveLength(1);
  expect(await shown()).toHaveLength(0);
  releaseRun("busy");
  await expect(check()).resolves.toBeUndefined();
});

it("只列排除项时按类别报超时，记实际等待时长，名额占满转为停用后仍有期限", async () => {
  const { app, profile, shown, timeout, rings } = await setup();
  app.config.agents.policy = policySchema.parse({ classes: { routine: { strict: true, deny: ["model:gemini"] } } });
  app.config.agents.queueTimeoutMinutes = 5;
  const r = await createRun(app, { userId: "owner", kind: "ingest", title: "整理材料" });
  const check = () => checkPolicyCapacity(app, policyScope(app, r.kind)!, [profile], "owner", r.id, false);
  const clock = vi.spyOn(Date, "now").mockReturnValue(T);
  undo.push(() => clock.mockRestore());
  await setRunOutput(app, r.id, { aiPolicyWaitSince: T - MIN, aiPolicyWaitUntil: null });
  app.config.agents.disabled = { writer: { note: "先停一停" } } as never;
  await expect(check()).rejects.toBeInstanceOf(ResumeRunAt);
  expect((await getRun(app, r.id)).output.aiPolicyWaitUntil).toBe(T + 5 * MIN);
  app.config.agents.queueTimeoutMinutes = 30;
  clock.mockReturnValue(T + 5 * MIN + 2_000);
  await expect(check()).rejects.toThrow("等待 AI 超时：日常整理按当前规则没有可用的 AI");
  const [card] = await shown();
  expect(card.title).toBe("等不到 AI：日常整理");
  expect(card.body).toContain("上次等了 6 分 2 秒");
  expect(card.body).toMatch(/原因：写手.*停用/);
  expect(card.body).not.toMatch(/undefined|只能用这个 AI/);
  await timeout(Date.now(), { use: [], classId: "writing" });
  expect(rings()).toBe(2);
  await sweepAiWaits(app, Date.now() + 24 * 60 * MIN);
  expect((await shown()).map(n => n.title).sort()).toEqual(["近一天没有新的等待超时：写作", "近一天没有新的等待超时：日常整理"]);
});

it("旧的空名单提醒沿用原卡，修正标题时不再响", async () => {
  const { app, timeout, sent, rings, shown } = await setup();
  const scope = { use: [], classId: "routine" as const };
  await timeout(T, scope);
  const first = sent[0]!;
  await markPushed(app, first.id, "lark", "om_1");
  const row = await one<{ value: string }>(app.db, "select value from kv where key = 'ai_wait_notices'");
  await setKv(app.db, "ai_wait_notices", JSON.stringify({ [JSON.stringify(["owner", []])]: Object.values(JSON.parse(row!.value))[0] }));
  await sweepAiWaits(app, T + MIN);
  expect(sent.at(-1)).toMatchObject({ title: "等不到 AI：日常整理", urgency: "silent", replaces: first.id });
  await timeout(T + 2 * MIN, scope);
  await sweepAiWaits(app, T + MIN + UPDATE_MS);
  expect(rings()).toBe(1);
  expect((await shown())[0]!.body).toContain("2 次没做成");
});

it("同一个 AI 只响一次，后来的在同一条上累计，恢复后变成已读", async () => {
  const { app, timeout, shown, rings, sent } = await setup();
  for (let i = 0; i < 12; i++) await timeout(T + i * 1000);
  await timeout(T + UPDATE_MS, { classId: "routine" });
  expect(rings()).toBe(1);
  const [open, ...others] = await shown();
  expect(others).toEqual([]);
  expect(open).toMatchObject({ title: "等不到 AI：写手 · gpt-6.2-sol", tone: "warning", unread: true });
  expect(open!.body).toContain("13 次没做成（写作 12 次、日常整理 1 次）");
  expect(open!.body).toContain("最近一次：写第 13 页");

  // 刚过完最后一次不收；安静半小时、AI 又能用了才收，不再响铃。
  await sweepAiWaits(app, T + UPDATE_MS + QUIET_MS - MIN);
  expect((await shown())[0]!.title).toMatch(/^等不到/);
  await sweepAiWaits(app, T + UPDATE_MS + QUIET_MS);
  expect(await shown()).toMatchObject([{ title: "又能用了：写手 · gpt-6.2-sol", tone: "done", unread: false }]);
  expect((await shown())[0]!.body).toContain("有 13 次没做成");
  expect(rings()).toBe(1);
  expect(sent.at(-1)).toMatchObject({ urgency: "silent", tone: "done" });
  // 收起以后再扫，不再写新的通知。
  const rows = (await all(app.db, "select id from notifications")).length;
  await sweepAiWaits(app, T + UPDATE_MS + QUIET_MS + MIN);
  expect((await all(app.db, "select id from notifications")).length).toBe(rows);
});

it("次数最多十分钟更新一次，扫的时候补上", async () => {
  const { app, timeout, shown } = await setup();
  await timeout(T);
  await timeout(T + MIN);
  expect((await shown())[0]!.body).toContain("1 次没做成");
  await sweepAiWaits(app, T + 2 * MIN);
  expect((await shown())[0]!.body).toContain("1 次没做成");
  await sweepAiWaits(app, T + UPDATE_MS);
  expect((await shown())[0]!.body).toContain("2 次没做成");
});

it("AI 还用不了就不收，写明为什么；一天没有任务再等它才收", async () => {
  const { app, timeout, shown } = await setup();
  app.config.agents.disabled = { writer: { note: "先停一停" } } as never;
  await timeout(T);
  expect((await shown())[0]!.body).toMatch(/原因：.*停用/);
  await sweepAiWaits(app, T + QUIET_MS + MIN);
  expect((await shown())[0]!.title).toMatch(/^等不到/);
  await sweepAiWaits(app, T + 24 * 60 * MIN);
  expect((await shown())[0]).toMatchObject({ title: "没有任务再等它了：写手 · gpt-6.2-sol", unread: false });
});

it("十二小时内又等不到，改回同一条；过了才再响一次，旧的算已读", async () => {
  const { app, timeout, shown, rings } = await setup();
  await timeout(T);
  await sweepAiWaits(app, T + QUIET_MS);
  await timeout(T + 60 * MIN);
  expect(rings()).toBe(1);
  expect(await shown()).toMatchObject([{ title: "等不到 AI：写手 · gpt-6.2-sol", tone: "warning" }]);
  expect((await shown())[0]!.body).toContain("1 次没做成");
  await timeout(T + RING_MS + MIN);
  expect(rings()).toBe(2);
  expect((await shown()).filter(n => n.unread)).toHaveLength(1);
});

it("不同的人、不同的 AI 各一条", async () => {
  const { app, timeout, shown, rings } = await setup();
  const userId = (await createUser(app, { id: "reader", name: "小林" })).id;
  await timeout(T);
  await timeout(T, { userId });
  await timeout(T, { use: ["cheap"], classId: "routine" });
  expect(rings()).toBe(3);
  expect(await shown(userId)).toHaveLength(1);
  // 改规则要有权限，没有的人不给他指这条路。
  expect((await shown(userId))[0]!.body).not.toContain("设置 →");
  expect((await shown()).find(n => n.title.includes("写手"))!.body).toContain("设置 → 后端与模型 → 规则 →“写作”");
});

it("已经推出去的那张只改卡片，不再响", async () => {
  const { app, timeout, shown, sent, rings } = await setup();
  await timeout(T);
  await markPushed(app, (await shown())[0]!.id, "lark", "om_1");
  await timeout(T + UPDATE_MS);
  expect(rings()).toBe(1);
  expect(sent.at(-1)).toMatchObject({ urgency: "silent", tone: "warning", replaces: sent[0]!.id });
});

it("夜里压着没推的那条，更新后仍然等早上推", async () => {
  const { app, timeout, sent } = await setup();
  await timeout(T);
  await run(app.db, "update notifications set context = json_set(context, '$.deferred', 1)");
  await timeout(T + UPDATE_MS);
  expect(sent.at(-1)).toMatchObject({ urgency: "normal", replaces: sent[0]!.id });
});

it("后端刚出过故障时不算恢复", async () => {
  const { app, profile, timeout, shown } = await setup();
  await timeout(T);
  markDown(app, profile, "刚崩过一次", Date.now() + QUIET_MS);
  await sweepAiWaits(app, T + QUIET_MS + MIN);
  expect((await shown())[0]!.title).toMatch(/^等不到/);
});
