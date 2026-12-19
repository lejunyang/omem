import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as roles from "../../../src/kernel/agent/jobs/role.ts";
import { createRun, runEvents, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { clearOutOfQuota } from "../../../src/kernel/agent/backends/capacity.ts";
import { addNotificationSink, notify } from "../../../src/kernel/asks/notify.ts";
import { one, run } from "../../../src/core/db.ts";
import { decide, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";

describe("巡检 handler 的预筛与补看（真实 ACP 路径）", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-heartbeat-"));
  const prompts = join(home, "prompts.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_PROMPT_LOG: prompts } }] },
    sessions: { background: { enabled: false } },
    ai: { providers: [{ id: "d", name: "决策", kind: "openai" }], decision: { provider: "d" } },
  }));
  const { app, server } = await boot(readyHome(home), { port: 0, quiet: true, background: false });
  setKey(home, "d", "test-key");
  let asked = 0;
  let probability = 0.1;
  let sourceId = "";
  let gateBody = "";
  const promptLog = () => existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s) as string) : [];
  const skipped = () => JSON.parse(one<{ value: string }>(app.db, "select value from kv where key = 'heartbeat_skipped'")?.value ?? "[]");
  const tick = async () => {
    const queued = createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检" });
    const done = await waitForRun(app, queued.id);
    expect(done.error).toBeNull();
    expect(done.status).toBe("done");
    return done;
  };
  const expectStarted = (id: string) => {
    expect(promptLog()).toHaveLength(1);
    expect(promptLog()[0]).toContain(sourceId);
    expect(promptLog()[0]).toContain("食堂本周菜单");
    expect(runEvents(app, id).some((e) => e.type === "prompt")).toBe(true);
  };
  beforeEach(() => {
    asked = 0;
    resetDecisionCooldownForTests();
    gateBody = "";
    run(app.db, "delete from notifications");
    run(app.db, "delete from kv where key = 'notify_later_slot'");
    probability = 0.1;
    app.config.heartbeat.gate = "decision";
    run(app.db, "delete from kv where key in ('heartbeat_at', 'heartbeat_skipped', 'heartbeat_sweep_at', 'heartbeat_skipped_since', 'heartbeat_source_cursor')");
    run(app.db, "update sources set deleted_at = ?", new Date().toISOString());
    run(app.db, "update items set status = 'done'");
    writeFileSync(prompts, "");
    upsertItem(app, undefined, { spaceId: "personal", title: "等待审计材料", kind: "waiting", waitingOn: "小王" }, "user");
    sourceId = upsertSource(app, { spaceId: "personal", kind: "doc", uri: `doc:menu-${Date.now()}`, title: "食堂本周菜单", text: "周一：番茄炒蛋。" }).id;
    setDecisionFetchForTests((async (_url, init) => {
      gateBody = String(init?.body);
      asked++;
      return new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability }] }));
    }) as typeof fetch);
  });
  afterAll(async () => {
    setDecisionFetchForTests(null);
    await server.close();
  });

  it("历史反应同时交给预筛和 Agent", async () => {
    probability = 0.9;
    const at = new Date(Date.now() - 72 * 3600_000).toISOString();
    run(app.db, "insert into runs(id,kind,status,title,created_at) values('history','heartbeat','done','以前的巡检',?)", at);
    for (let i = 0; i < 5; i++) run(app.db, "insert into notifications(id,at,title,body,context,outcome,outcome_at) values(?,?,?,'',?,'unread',?)", `old${i}`, at, "以前的提醒", JSON.stringify({ runId: "history" }), at);
    await tick();
    const sentence = "近 30 天发了 5 条：本人处理了 0 条，本人先一步已经知道 0 条，只看了 0 条，没看 5 条，表示过反感 0 条";
    expect(gateBody).toContain("本人对以往巡检提醒的反应"); expect(gateBody).toContain(sentence);
    expect(promptLog()[0]).toContain("本人对以往提醒的反应"); expect(promptLog()[0]).toContain(sentence);
  }, 60_000);

  it("同一件事近一天已经告诉过本人时，任务里带出那条通知和本人的反应，不在“上次巡检以来”里再列一遍", async () => {
    probability = 0.9;
    const item = one<{ id: string }>(app.db, "select id from items where status != 'done' and title = '等待审计材料'")!;
    const n = notify(app, { userId: "owner", title: "等待审计材料：小王说周五前给不了", body: "小王在群里说审计材料要到下周二。\n原话见群聊。", entity: "item", entityId: item.id, sourceRefs: [], graceDone: true }, { push: false });
    run(app.db, "update notifications set at = ?, read_at = ? where id = ?", new Date(Date.now() - 3 * 3600_000).toISOString(), new Date(Date.now() - 2 * 3600_000).toISOString(), n.id);
    notify(app, { userId: "owner", title: "周报已生成", body: "可以去看了。" }, { push: false });
    await tick();
    const task = promptLog()[0];
    expect(task).toContain("最近 24 小时已经告诉过本人的（关于下面这些事项，最新的在前，括号里是本人的反应。说过的不再说；要再提，写清和上次相比变了什么）：");
    expect(task).toContain(`${item.id}「等待审计材料：小王说周五前给不了」：小王在群里说审计材料要到下周二。（只在网页通知里；本人已读`);
    expect(task.split("等待审计材料：小王说周五前给不了")).toHaveLength(2);
    expect(task).toContain("上次巡检以来已经发给本人的通知"); expect(task).toContain("周报已生成");
  }, 60_000);

  it("没有新材料的 tick 仍然释放稍后通知", async () => {
    run(app.db, "update sources set updated_at = ? where id = ?", new Date(Date.now() - 72 * 3600_000).toISOString(), sourceId);
    app.config.notify.laterTimes = ["00:00"];
    const delivered: string[] = [];
    addNotificationSink((n) => { if (n.title === "后台查询已完成") delivered.push(n.id); });
    const held = notify(app, { userId: "owner", title: "后台查询已完成", urgency: "later" });
    expect(delivered).toEqual([]);
    await tick();
    expect(asked).toBe(0); expect(delivered).toEqual([held.id]);
    expect(one<{ held: number | null }>(app.db, "select json_extract(context, '$.held') held from notifications where id = ?", held.id)?.held).toBeNull();
  }, 60_000);

  it("聊天整理任务带上这个会话以往提醒的反应", async () => {
    const chat = upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_context", title: "项目 A 会话", text: "需要核对退款口径。" });
    const at = new Date(Date.now() - 72 * 3600_000).toISOString();
    for (let i = 0; i < 5; i++) run(app.db, "insert into notifications(id,at,title,body,context,outcome,outcome_at) values(?,?,?,'',?,'unread',?)", `context${i}`, at, "以前的提醒", JSON.stringify({ sourceRefs: [`src:${chat.id}#L1`] }), at);
    const queued = createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理会话", input: { sourceIds: [chat.id] } });
    const done = await waitForRun(app, queued.id);
    expect(done.error).toBeNull();
    expect(promptLog()[0]).toContain("本人对这个会话里以往提醒的反应：近 30 天发了 5 条");
  }, 60_000);

  it("无关材料安静跳过，不启动 Agent，并保存材料 ID", async () => {
    const done = await tick();
    expect(asked).toBe(1);
    expect(done.output).toMatchObject({ quiet: true, gated: true, summary: expect.stringContaining("不用看") });
    expect(promptLog()).toEqual([]);
    expect(runEvents(app, done.id).filter((e) => e.type === "prompt" || e.type === "session")).toEqual([]);
    expect(skipped()).toEqual([sourceId]);
  }, 60_000);

  it.each(["定时", "手动", "直接关注"] as const)("%s 巡检遇到决策模型额度用完：只延后定时的普通材料，不让这批丢失", async mode => {
    try {
      setDecisionFetchForTests(async () => { asked++; return new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }), { status: 429 }); });
      await expect(decide(app, "合成限流样本", { type: "yesno", instructions: "要看吗" }, { task: "heartbeat" })).rejects.toThrow("429");
      if (mode === "直接关注") upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "跟这份材料", sourceRefs: [sourceId] }, "user");
      const queued = createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检",
        trigger: mode === "手动" ? { via: "member" } : { via: "schedule", source: { kind: "schedule", id: "heartbeat", name: "巡检" } } });
      const done = await waitForRun(app, queued.id);
      expect(done.status).toBe("done");
      expect(asked).toBe(1); // Only the seed reached the provider.
      if (mode === "定时") {
        expect(done.output).toMatchObject({ gated: true, summary: expect.stringContaining("未判") });
        expect(promptLog()).toEqual([]); expect(skipped()).toContain(sourceId);
      } else { expectStarted(done.id); expect(done.output.gated).toBeUndefined(); }
    } finally { clearOutOfQuota(app, "key:d"); }
  }, 60_000);

  it.each(["run", "skip"] as const)("决策模型暂停时，定时巡检按 %s 处理普通材料，下一轮不重读", async onNoJudge => {
    app.config.ai.decision.tasks = { "heartbeat:heartbeat": { onNoJudge } };
    try {
      setDecisionFetchForTests(async () => new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }), { status: 429 }));
      await expect(decide(app, "合成限流样本", { type: "yesno", instructions: "要看吗" }, { task: "heartbeat" })).rejects.toThrow("429");
      const queued = createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检",
        trigger: { via: "schedule", source: { kind: "schedule", id: "heartbeat", name: "巡检" } } });
      const done = await waitForRun(app, queued.id);
      expect(done.status).toBe("done");
      expect(skipped()).toEqual([]);
      if (onNoJudge === "run") expectStarted(done.id);
      else {
        expect(done.output).toMatchObject({ gated: true, summary: expect.stringContaining("跳过") });
        expect(promptLog()).toEqual([]);
      }
      expect((await tick()).output.summary).toBe("没有新动静");
      expect(promptLog()).toHaveLength(onNoJudge === "run" ? 1 : 0);
    } finally {
      delete app.config.ai.decision.tasks;
      run(app.db, "delete from kv where key = 'decision_spent'");
    }
  }, 60_000);

  it("预筛认为要看时启动 Agent，任务列出新材料", async () => {
    probability = 0.9;
    const done = await tick();
    expect(asked).toBe(1);
    expectStarted(done.id);
    expect(done.output.gated).toBeUndefined();
  }, 60_000);

  it("跳过 13 小时后直接补看，即使没有新材料也带上跳过的材料，结束后清空", async () => {
    await tick();
    expect(skipped()).toEqual([sourceId]);
    expect(asked).toBe(1);
    run(app.db, "update kv set value = ? where key = 'heartbeat_sweep_at'", new Date(Date.now() - 13 * 3600_000).toISOString());
    // Ensure the next tick cannot rediscover the skipped source as fresh.
    run(app.db, "update sources set updated_at = ? where id = ?", new Date(Date.now() - 3600_000).toISOString(), sourceId);
    const done = await tick();
    expect(asked).toBe(1);
    expectStarted(done.id);
    expect(skipped()).toEqual([]);
  }, 60_000);

  it("关闭预筛直接启动 Agent，不询问决策模型", async () => {
    app.config.heartbeat.gate = "off";
    const done = await tick();
    expect(asked).toBe(0);
    expectStarted(done.id);
  }, 60_000);

  it("补看积累超过 60 份时，不丢弃尚未交给助手的材料", async () => {
    const ids = [sourceId];
    for (let i = 0; i < 60; i++) ids.push(upsertSource(app, {
      spaceId: "personal", kind: "doc", uri: `doc:skipped-${i}`, title: `待补看材料 ${i}`, text: "待补看。",
    }).id);
    run(app.db, "update sources set updated_at = ? where deleted_at is null", new Date(Date.now() - 3600_000).toISOString());
    for (const [key, value] of [
      ["heartbeat_at", new Date().toISOString()],
      ["heartbeat_skipped", JSON.stringify(ids)],
      ["heartbeat_sweep_at", new Date(Date.now() - 13 * 3600_000).toISOString()],
    ]) run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);
    await tick();
    expect(asked).toBe(0);
    expect(promptLog()).toHaveLength(1);
    const task = promptLog()[0];
    const pending: string[] = skipped();
    // A batch limit may defer sources, but must retain those not included in the task.
    expect(ids.filter((id) => !task.includes(id) && !pending.includes(id))).toEqual([]);
  }, 60_000);

  it("76 同时到的材料按更新时间和 ID 跨批，先读到的下一轮不重读", async () => {
    app.config.heartbeat.gate = "off";
    const ids = [sourceId];
    for (let i = 0; i < 75; i++) ids.push(upsertSource(app, {
      spaceId: "personal", kind: "doc", uri: `doc:burst-${i}`, title: `新材料 ${i}`, text: "待查看。",
    }).id);
    run(app.db, "update sources set updated_at = ? where deleted_at is null", new Date(Date.now() - 10_000).toISOString());
    ids.sort();
    await tick(); await tick(); await tick();
    const logs = promptLog();
    expect(logs).toHaveLength(2);
    const listed = (task: string) => ids.filter(x => task.includes(`- ${x} personal:`));
    expect(listed(logs[0])).toEqual(ids.slice(0, 60));
    expect(listed(logs[1])).toEqual(ids.slice(60));
    expect(asked).toBe(0);
  }, 60_000);

  it("新材料和到期补看同时积压时，每轮都能处理两边", async () => {
    const at = Date.now();
    const seed = (label: string, age: number, n: number) => Array.from({ length: n }, (_, i) => {
      const { id } = upsertSource(app, { spaceId: "personal", kind: "doc", uri: `doc:mixed-${label}-${i}`, title: `${label}${i}`, text: "待看。" });
      run(app.db, "update sources set updated_at=? where id=?", new Date(at - age).toISOString(), id);
      return id;
    });
    const newIds = [sourceId, ...seed("新材料", 1000, 30)];
    const deferredIds = seed("到期补看", 60_000, 35);
    for (const [key, value] of [
      ["heartbeat_at", new Date(at - 5000).toISOString()],
      ["heartbeat_sweep_at", new Date(at - 13 * 3600_000).toISOString()],
      ["heartbeat_skipped", JSON.stringify(deferredIds)],
    ]) run(app.db, "insert into kv(key,value) values(?,?)", key, value);
    await tick(); await tick();
    const [first, second] = promptLog();
    const count = (task: string, ids: string[]) => ids.filter(id => task.includes(`- ${id} personal:`)).length;
    expect([count(first, newIds), count(first, deferredIds)]).toEqual([30, 30]);
    expect([count(second, newIds), count(second, deferredIds)]).toEqual([1, 5]);
    expect(skipped()).toEqual([]);
    expect(asked).toBe(0);
  }, 60_000);

  it("Agent 失败或提前截断不确认材料；旧诊断时钟更新也不影响下轮接着处理", async () => {
    app.config.heartbeat.gate = "off";
    run(app.db, "update sources set updated_at=? where id=?", new Date(Date.now() - 20_000).toISOString(), sourceId);
    const stopped = vi.spyOn(roles, "agent").mockRejectedValueOnce(new Error("合成失败")).mockResolvedValueOnce({
      text: "只处理了部分", stopReason: "max_tokens", agent: "fake", profileId: "fake", ai: { profile: "fake" },
    });
    try {
      const first = createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检" });
      await expect(waitForRun(app, first.id)).resolves.toMatchObject({ status: "failed", error: "合成失败" });
      const point = () => one<{ value: string }>(app.db, "select value from kv where key='heartbeat_source_cursor'")?.value;
      const pending = point();
      expect(pending).toContain("until");
      const incomplete = await tick();
      expect(incomplete.output.summary).toContain("保留本批");
      expect(point()).toEqual(pending);
      expect(stopped.mock.calls.at(-1)?.[3]).toContain(sourceId);
      expect(promptLog()).toEqual([]);
    } finally { stopped.mockRestore(); }
    const done = await tick();
    expectStarted(done.id);
    await tick();
    expect(promptLog()).toHaveLength(1);
  }, 60_000);


  it.each(["范围", "版本"])("Agent 交回时 %s 已变，不提交旧的材料批次", async (changed) => {
    app.config.heartbeat.gate = "off";
    run(app.db, "update sources set updated_at=? where id=?", new Date(Date.now() - 2000).toISOString(), sourceId);
    const mock = vi.spyOn(roles, "agent").mockImplementationOnce(async ctx => {
      if (changed === "范围") run(app.db, "update runs set scope='[]' where id=?", ctx.run.id);
      else run(app.db, "update sources set hash='synthetic-next-revision' where id=?", sourceId);
      return { text: "处理了原来那一版", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
    });
    try { await tick(); } finally { mock.mockRestore(); }
    const pending = one<{ value: string }>(app.db, "select value from kv where key='heartbeat_source_cursor'")?.value;
    expect(pending).toContain("until");
    expectStarted((await tick()).id);
  }, 60_000);

  function burst(n: number) {
    const ids = Array.from({ length: n }, (_, i) => upsertSource(app, {
      spaceId: "personal", kind: "doc", uri: `doc:budget-${i}`, title: `批次测试 ${i}`, text: "虚构材料。",
    }).id);
    return ids;
  }
});
