import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { markKeyPaused } from "../../../src/kernel/agent/backends/capacity.ts";
import { one, run } from "../../../src/core/db.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { commitFresh, freshPage, gateMaterial, heartbeatGate, keepSkipped, sweepDue, swept, type Fresh } from "../../../src/loops/supervise/heartbeat-gate.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { openHome, testApp } from "../../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { setDecisionFetchForTests(null); for (const app of apps.splice(0)) { if (app.db.isOpen) app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

function setup() {
  const app = testApp(); apps.push(app);
  const chat = upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_a", title: "项目 A 退款群", text: `${"早先的讨论。".repeat(60)}\n小王：审计材料已经发你邮箱了` });
  const doc = upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:menu", title: "食堂本周菜单", text: "周一：番茄炒蛋。" });
  const waiting = upsertItem(app, undefined, { spaceId: "personal", title: "等小王补齐审计材料", kind: "waiting", waitingOn: "小王", sourceRefs: [`src:${chat.id}#L1-L2`] }, "user");
  const fresh: Fresh[] = [
    { id: doc.id, space_id: "personal", uri: "doc:menu", title: "食堂本周菜单", kind: "doc" },
    { id: chat.id, space_id: "personal", uri: "lark:oc_a", title: "项目 A 退款群", kind: "chat" },
  ];
  return { app, chat, doc, waiting, fresh };
}

function withDecision(app: ReturnType<typeof testApp>, probability: number, seen?: (body: string) => void) {
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  let asked = 0;
  setDecisionFetchForTests((async (_u: string, init: RequestInit) => (asked++, seen?.(String(init.body)), new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability }] })))) as unknown as typeof fetch);
  return () => asked;
}

it("shows the decision model the items, each new source with a piece of it, and which source an item came from", () => {
  const { app, waiting, fresh } = setup();
  const m = gateMaterial(app, waiting.userId, [waiting], fresh, [{ title: "简报 · 周一" }]);
  expect(m["关注和等待中的事项"]).toContain("[等待] 等小王补齐审计材料（等 小王）");
  const lines = m["上次巡检以来的新材料"].split("\n");
  // Where a waited-for item came from goes first, with the end of the chat (its newest lines).
  expect(lines[0]).toContain("项目 A 退款群");
  expect(lines[0]).toContain("事项「等小王补齐审计材料」的来源");
  expect(lines[0]).toContain("审计材料已经发你邮箱了");
  expect(lines[1]).toBe("  精读：还没读到");
  expect(lines[2]).toContain("食堂本周菜单");
  expect(lines[2]).toContain("番茄炒蛋");
  expect(lines[3]).toBe("  精读：还没读到");
  expect(m["这段时间已经发给本人的通知"]).toContain("简报 · 周一");
});

it("lets the agent look unless the decision model says there is nothing, and never skips what it could not show or judge", async () => {
  const { app, waiting, fresh } = setup();
  // No decision model: as before.
  expect(await heartbeatGate(app, [waiting], fresh, [])).toEqual({ look: true, why: "" });
  let body = "";
  const asked = withDecision(app, 0.08, (b) => (body = b));
  const no = await heartbeatGate(app, [waiting], fresh, []);
  expect(no.look).toBe(false);
  expect(no.why).toContain("不用看");
  expect(body).toContain("等小王补齐审计材料");
  expect(asked()).toBe(1);
  withDecision(app, 0.44);
  const lowered = await heartbeatGate(app, [waiting], fresh, []);
  expect(lowered.look).toBe(true);
  expect(lowered.why).toContain("把握不到 0.6，按要看处理");
  // Turned off: not asked.
  app.config.heartbeat.gate = "off";
  expect((await heartbeatGate(app, [waiting], fresh, [])).look).toBe(true);
  expect(asked()).toBe(1);
  app.config.heartbeat.gate = "decision";
  // More than it can be shown: handed over unasked.
  const many = Array.from({ length: 31 }, (_, i) => ({ ...fresh[0], id: `s_many_${i}` }));
  const over = await heartbeatGate(app, [waiting], many, []);
  expect(over.look).toBe(true);
  expect(over.why).toContain("31");
  expect(asked()).toBe(1);
  // "Yes" and a failing model both hand it over.
  withDecision(app, 0.9);
  expect((await heartbeatGate(app, [waiting], fresh, [])).look).toBe(true);
  setDecisionFetchForTests((async () => new Response("{}", { status: 500 })) as unknown as typeof fetch);
  const failed = await heartbeatGate(app, [waiting], fresh, []);
  expect(failed.look).toBe(true);
  expect(failed.why).toContain("预筛没成");
});

it("分级预筛全部暂停时，定时巡检沿用任务配置处理普通材料", async () => {
  const { app, fresh } = setup();
  const calls = withDecision(app, 0.9);
  app.config.ai.decision.routes = { heartbeat: ["tiny", "small"] };
  app.config.ai.decision.tiers = {
    tiny: { models: [{ provider: "d", model: "a" }], agree: "any" },
    small: { models: [{ provider: "d", model: "b" }], agree: "all" },
  };
  markKeyPaused(app, "d", "a", "daily");
  const tick = () => heartbeatGate(app, [], [fresh[0]], [], undefined, {}, undefined, { schedule: "heartbeat", active: [] });
  expect(await tick()).toMatchObject({ look: false, why: expect.stringContaining("留到补看") });
  app.config.ai.decision.tasks = { "heartbeat:heartbeat": { onNoJudge: "skip" } };
  expect(await tick()).toMatchObject({ look: false, skip: true });
  app.config.ai.decision.tasks["heartbeat:heartbeat"].onNoJudge = "run";
  expect((await tick()).look).toBe(true);
  expect(calls()).toBe(0);
});

it("keeps what was skipped for a sweep after sweepHours, and forgets it once swept", () => {
  const { app, chat, doc, fresh } = setup();
  expect(sweepDue(app)).toEqual([]);
  keepSkipped(app, [fresh[0]]);
  keepSkipped(app, fresh);
  // Not yet: the first skip started the clock.
  expect(sweepDue(app)).toEqual([]);
  run(app.db, "update kv set value = ? where key = 'heartbeat_sweep_at'", new Date(Date.now() - 13 * 3600_000).toISOString());
  expect(sweepDue(app).map((s) => s.id).sort()).toEqual([chat.id, doc.id].sort());
  // A source deleted meanwhile is not handed over.
  run(app.db, "update sources set deleted_at = ? where id = ?", new Date().toISOString(), doc.id);
  expect(sweepDue(app).map((s) => s.id)).toEqual([chat.id]);
  // Handed nothing yet (the tick was full): the list stays and the sweep stays due.
  swept(app, []);
  expect(sweepDue(app).map((s) => s.id)).toEqual([chat.id]);
  swept(app, sweepDue(app));
  expect(sweepDue(app)).toEqual([]);
  expect(one<{ value: string }>(app.db, "select value from kv where key = 'heartbeat_skipped'")?.value).toBe("[]");
});


it("持久化半开扫描窗口，同一毫秒后来写入的材料下一窗再读，旧提交不能退游标", () => {
  const { app, fresh } = setup();
  const old = "2026-12-18T00:00:00.000Z";
  const cut = "2026-12-18T00:15:00.000Z";
  const next = "2026-12-18T00:30:00.000Z";
  const ids = fresh.map(s => s.id).sort();
  run(app.db, "update sources set updated_at=?", old);
  const first = freshPage(app, "owner", old, cut, 1);
  expect(first.sources.map(s => s.id)).toEqual(ids.slice(0, 1));
  const later = upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:boundary", title: "恰好在采样时间", text: "新内容。" });
  run(app.db, "update sources set updated_at=? where id=?", cut, later.id);
  // The pending first page did not reach a model or the deferred queue before restart.
  app.db.close();
  const reopened = openHome(app.home);
  try {
    const retry = freshPage(reopened, "owner", next, next, 1);
    expect(retry.sources.map(s => s.id)).toEqual(ids.slice(0, 1));
    expect(commitFresh(reopened, retry)).toBe("committed");
    expect(commitFresh(reopened, first)).toBe("stale");
    const drain = freshPage(reopened, "owner", next, next, 60);
    expect(drain.since).toBe(old);
    expect(drain.sources.map(s => s.id)).toEqual(ids.slice(1));
    expect(commitFresh(reopened, drain)).toBe("committed");
    const newWindow = freshPage(reopened, "owner", next, next, 60);
    expect(newWindow.since).toBe(cut);
    expect(newWindow.sources.map(s => s.id)).toEqual([later.id]);
  } finally { reopened.db.close(); }
});

it("补看队列满时既不挤掉旧材料，也不确认新材料", () => {
  const { app, fresh } = setup();
  const old = "2026-12-18T00:00:00.000Z";
  const cut = "2026-12-18T00:15:00.000Z";
  run(app.db, "update sources set updated_at=?", old);
  const oldIds = Array.from({ length: 200 }, (_, i) => ({ ...fresh[0], id: `s_past_${i}` }));
  expect(keepSkipped(app, oldIds)).toBe(true);
  const attempted = freshPage(app, "owner", old, cut, 60);
  expect(commitFresh(app, attempted, attempted.sources)).toBe("full");
  expect(freshPage(app, "owner", cut, cut, 60).sources.map(s => s.id)).toEqual(attempted.sources.map(s => s.id));
  const still = one<{ value: string }>(app.db, "select value from kv where key='heartbeat_skipped'")?.value;
  expect(JSON.parse(still ?? "[]")).toEqual(oldIds.map(s => s.id));
});

it("分批推迟仍保留相同源最早待看的时间，补看后仅清已交材料", () => {
  const { app, fresh } = setup();
  const old = "2026-12-18T00:00:00.000Z";
  expect(keepSkipped(app, [fresh[0]], old)).toBe(true);
  expect(keepSkipped(app, fresh, "2026-12-18T00:15:00.000Z")).toBe(true);
  run(app.db, "update kv set value=? where key='heartbeat_sweep_at'", new Date(Date.now() - 13 * 3600_000).toISOString());
  const due = sweepDue(app);
  expect(due.find(s => s.id === fresh[0].id)?.since).toBe(old);
  swept(app, [due.find(s => s.id === fresh[0].id)!]);
  expect(sweepDue(app).map(s => s.id)).toEqual([fresh[1].id]);
});


it("旧补看回执不能移除后来补进、起点变早或版本已变的材料", () => {
  const { app, fresh } = setup();
  const original = "2026-12-18T00:15:00.000Z";
  const earlier = "2026-12-18T00:00:00.000Z";
  expect(keepSkipped(app, [fresh[0]], original)).toBe(true);
  run(app.db, "update kv set value=? where key='heartbeat_sweep_at'", new Date(Date.now() - 13 * 3600_000).toISOString());
  const old = sweepDue(app);
  expect(old.map(s => s.id)).toEqual([fresh[0].id]);
  expect(keepSkipped(app, fresh, earlier)).toBe(true);
  swept(app, old);
  expect(sweepDue(app).map(s => s.id).sort()).toEqual(fresh.map(s => s.id).sort());
  expect(sweepDue(app).every(s => s.since === earlier)).toBe(true);
  const pending = sweepDue(app);
  // An edit in the same clock millisecond can have a new hash on the same cursor tuple.
  run(app.db, "update sources set hash='synthetic-next-revision' where id=?", fresh[0].id);
  swept(app, pending);
  expect(sweepDue(app).map(s => s.id)).toEqual([fresh[0].id]);
  expect(sweepDue(app)[0].revision?.hash).toBe("synthetic-next-revision");
  swept(app, sweepDue(app));
  expect(sweepDue(app)).toEqual([]);
});
