import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { markDown } from "../../../../src/kernel/agent/backends/capacity.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { QUIET_MS, reportAiTimeout, RING_MS, sweepAiWaits, UPDATE_MS } from "../../../../src/kernel/agent/prompt/ai-wait-notice.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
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
