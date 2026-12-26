import { seqMap } from "../../../src/core/seq.ts";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as roles from "../../../src/kernel/agent/jobs/role.ts";
import { addRunEvent, createRun, runEvents, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import type { RunTrigger } from "../../../src/kernel/runs/run-trigger.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { clearOutOfQuota } from "../../../src/kernel/agent/backends/capacity.ts";
import { addNotificationSink, notify } from "../../../src/kernel/asks/notify.ts";
import { one, run } from "../../../src/core/db.ts";
import { decide, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, until } from "../../helpers.ts";
import { appendToSource, markIngestedTo, upsertSource } from "../../../src/context/sources/store.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { openBatch } from "../../context/sources/import/results/opened.ts";

describe("巡检 handler 的预筛与补看（真实 ACP 路径）", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-heartbeat-"));
  const prompts = join(home, "prompts.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_PROMPT_LOG: prompts } }] },
    sessions: { background: { enabled: false } },
    ai: { providers: [{ id: "d", name: "决策", kind: "openai" }], decision: { provider: "d" } },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  setKey(home, "d", "test-key");
  let asked = 0;
  let probability = 0.1;
  let sourceId = "";
  let gateBody = "";
  const promptLog = () => existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s) as string) : [];
  const skipped = async () => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = 'heartbeat_skipped'"))?.value ?? "[]");
  const scheduled = { via: "schedule", source: { kind: "schedule", id: "heartbeat", name: "巡检" } } as const;
  const tick = async (trigger?: RunTrigger) => {
    const queued = await createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检", trigger });
    const done = await waitForRun(app, queued.id);
    expect(done.error).toBeNull();
    expect(done.status).toBe("done");
    return done;
  };
  const expectStarted = async (id: string) => {
    expect(promptLog()).toHaveLength(1);
    expect(promptLog()[0]).toContain(sourceId);
    expect(promptLog()[0]).toContain("食堂本周菜单");
    expect((await runEvents(app, id)).some((e) => e.type === "prompt")).toBe(true);
  };
  beforeEach(async () => {
    // What the test before set off may still be at work, and asks the same Agent.
    await until(async () => !await one(app.db, "select 1 from runs where status='running'"), 20_000);
    asked = 0;
    resetDecisionCooldownForTests();
    gateBody = "";
    await run(app.db, "delete from notifications");
    await run(app.db, "delete from kv where key = 'notify_later_slot'");
    probability = 0.1;
    app.config.heartbeat.gate = "decision";
    // This suite shares one home. A patrol from another test must not set this test's minimum gap.
    await run(app.db, "delete from runs where kind='heartbeat'");
    await run(app.db, "delete from kv where key in ('heartbeat_at', 'heartbeat_skipped', 'heartbeat_sweep_at', 'heartbeat_skipped_since', 'heartbeat_source_cursor')");
    await run(app.db, "update sources set deleted_at = ?", new Date().toISOString());
    await run(app.db, "update items set status = 'done'");
    writeFileSync(prompts, "");
    await upsertItem(app, undefined, { spaceId: "personal", title: "等待审计材料", kind: "waiting", waitingOn: "小王" }, "user");
    sourceId = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `doc:menu-${Date.now()}`, title: "食堂本周菜单", text: "周一：番茄炒蛋。" })).id;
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

  describe("精读预查与深查间隔", () => {
    const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
    const ingest = async (...sourceIds: string[]) => {
      const r = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理新材料", input: { sourceIds } });
      await openBatch(app, r.id);
      expect((await waitForRun(app, r.id)).status).toBe("done");
      writeFileSync(prompts, "");
      return r.id;
    };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      advance(1);
    });
    afterEach(() => {
      vi.useRealTimers();
      app.config.heartbeat.minGapMinutes = 120;
    });

    it("整批文档和聊天已读且没有写入，零请求，12 小时后直接补看", async () => {
      const chat = await appendToSource(app, { kind: "chat", spaceId: "personal", uri: "lark:oc_daily", title: "项目 A", lines: ["收到"] });
      await ingest(sourceId, chat.id);
      advance(1);
      const skippedRun = await tick(scheduled);
      expect(skippedRun.output).toMatchObject({ gated: true, heartbeatDefer: "precheck" });
      expect(asked).toBe(0);
      expect(promptLog()).toEqual([]);
      expect((await skipped()).sort()).toEqual([sourceId, chat.id].sort());
      advance(12 * 60);
      await expectStarted((await tick(scheduled)).id);
      expect(promptLog()[0]).toContain(chat.id);
      expect(asked).toBe(0);
      expect(await skipped()).toEqual([]);
    }, 60_000);

    it("活动待办直接引用已读文档时仍预筛，预筛只列关注和等待事项", async () => {
      await ingest(sourceId);
      await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "核对清单", sourceRefs: [`src:${sourceId}#L1`] }, "user");
      await tick(scheduled);
      expect(asked).toBe(1);
      expect(gateBody).toContain("精读：已读，没留下记忆、事项更新或提醒");
      expect(gateBody).not.toContain("核对清单");
    }, 60_000);

    it("已关闭事项的引用和只转交分诊的 notify 都不算本轮有进展", async () => {
      const runId = await ingest(sourceId);
      await upsertItem(app, undefined, { spaceId: "personal", title: "核对旧清单", status: "done", sourceRefs: [sourceId] }, "user");
      await addRunEvent(app, runId, "tool-write", { name: "notify", result: "已交给分诊" });
      expect((await tick(scheduled)).output.heartbeatDefer).toBe("precheck");
      expect(asked).toBe(0);
      expect(promptLog()).toEqual([]);
    }, 60_000);

    it("只留了记忆也问预筛，后续未启动助手的整理不会盖掉这次精读", async () => {
      const runId = await ingest(sourceId);
      const memory = await remember(app, { spaceId: "personal", kind: "experience", content: "项目 A 的菜单每周三由小林核对。", runId });
      await addRunEvent(app, runId, "tool-write", { name: "remember", args: { content: memory.content }, result: memory.id });
      advance(1);
      const at = new Date().toISOString();
      await run(app.db, `insert into runs(id,kind,user_id,space_id,status,input,created_at,finished_at)
        values('handoff','ingest','owner','personal','done',?,?,?)`, JSON.stringify({ sourceIds: [sourceId] }), at, at);
      await tick(scheduled);
      expect(asked).toBe(1);
      expect(gateBody).toContain("精读：已读，留下 1 条记忆");
      expect(gateBody).not.toContain(memory.content);
    }, 60_000);

    it("同批的事项和提醒只显示事项标题和提醒状态", async () => {
      const second = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:list", title: "本周清单", text: "周五前核对。" });
      const runId = await ingest(sourceId, second.id);
      const item = await upsertItem(app, undefined, { spaceId: "personal", title: "核对本周安排", detail: "核对明细只在事项里" }, "agent", runId);
      await addRunEvent(app, runId, "tool-write", { name: "upsert_item", args: { id: item.id } });
      await notify(app, { userId: "owner", runId, title: "请确认", body: "提醒正文只在通知里" }, { push: false });
      await addRunEvent(app, runId, "tool-write", { name: "notify", args: { body: "提醒正文只在通知里" } });
      advance(1);
      await tick(scheduled);
      expect(asked).toBe(1);
      expect(gateBody.match(/精读：已读，同批更新了事项「核对本周安排」 \/ 发了提醒/g)).toHaveLength(2);
      expect(gateBody).not.toContain(item.detail);
      expect(gateBody).not.toContain("提醒正文只在通知里");
    }, 60_000);

    it("文档换版、聊天追加后只推进了开始游标，均算还没读到", async () => {
      const group = { kind: "chat", spaceId: "personal", uri: "lark:oc_more", title: "项目 A" } as const;
      const chat = await appendToSource(app, { ...group, lines: ["第一行"] });
      await ingest(sourceId, chat.id);
      advance(1);
      await run(app.db, "update sources set updated_at=? where id=?", new Date().toISOString(), sourceId);
      await appendToSource(app, { ...group, lines: ["第二行"] });
      await markIngestedTo(app, chat.id);
      advance(1);
      await tick(scheduled);
      expect(asked).toBe(1);
      expect(gateBody.match(/精读：还没读到/g)).toHaveLength(2);
    }, 60_000);

    it("关闭关注后，原先关注的群聊精读没写入时留到补看", async () => {
      const chat = await appendToSource(app, { kind: "chat", spaceId: "personal", uri: "lark:oc_paused", title: "项目 A", lines: ["收到"] });
      await ingest(sourceId, chat.id);
      await saveContext(app, { kind: "place", name: "项目 A", chats: ["oc_paused"], userId: "owner" });
      syncModules({ modules: { disabled: ["intake"] } });
      try {
        advance(1);
        expect((await tick(scheduled)).output.heartbeatDefer).toBe("precheck");
        expect(asked).toBe(0);
      } finally { syncModules({}); }
    }, 60_000);

    it.each(["关注", "持续跟进"])("%s 正在看的会话即使精读没写入也交预筛", async kind => {
      const chatId = kind === "关注" ? "oc_watch" : "oc_follow";
      const chat = await appendToSource(app, { kind: "chat", spaceId: "personal", uri: `lark:${chatId}/2026-12`, title: "项目 A", lines: ["收到"] });
      await ingest(sourceId, chat.id);
      if (kind === "关注") await saveContext(app, { kind: "place", name: "项目 A", chats: [chatId], userId: "owner" });
      else {
        const c = await saveContext(app, { kind: "situation", name: "项目 A 跟进", userId: "owner" });
        await run(app.db, `insert into situation_instances(id,context_id,user_id,item_id,conversation_id,space_id,title,status,started_at,window_until,current,chat_id)
          values('sit_demo',?,'owner','i_follow','c_follow','personal','项目 A','active',?,?,'',?)`,
        c.id, new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString(), chatId);
      }
      advance(1);
      await tick(scheduled);
      expect(asked).toBe(1);
      expect(gateBody.match(/精读：已读/g)).toHaveLength(2);
    }, 60_000);

    it.each(["普通", "直接引用", "手动", "不限"])("上次深查结束 30 分钟后的巡检 · %s", async mode => {
      expect(app.config.heartbeat.minGapMinutes).toBe(120);
      probability = 0.9;
      await expectStarted((await tick(scheduled)).id);
      writeFileSync(prompts, "");
      asked = 0;
      advance(1);
      const next = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `doc:next-${mode}`, title: "项目 A 进展", text: "周五评审。" });
      if (mode === "直接引用") await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "跟进评审", watch: { sources: [next.id] } }, "user");
      if (mode === "不限") app.config.heartbeat.minGapMinutes = 0;
      if (mode === "普通") await upsertItem(app, undefined, { spaceId: "personal", kind: "reminder", title: "提交申请", remindAt: new Date().toISOString() }, "user");
      advance(29);
      const done = await tick(mode === "手动" ? { via: "member" } : scheduled);
      if (mode === "普通") {
        expect(done.output).toMatchObject({ quiet: true, heartbeatDefer: "gap", reminders: 1 });
        expect((done.output as { gated?: boolean }).gated).toBeUndefined();
        expect(await one(app.db, "select id from notifications where title='提醒：提交申请'")).toBeTruthy();
        expect(asked).toBe(0);
        expect(promptLog()).toEqual([]);
        // Held where it is, not put off to the sweep.
        expect(await skipped()).toEqual([]);
        // The deferred tick does not restart the clock. At the exact boundary the held batch is judged;
        // what came after it was held is the next page's.
        await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:boundary", title: "项目 A 公告", text: "已公布。" });
        advance(90);
        await tick(scheduled);
        expect(promptLog()[0]).toContain(next.id);
        expect(promptLog()[0]).not.toContain("项目 A 公告");
        expect(await skipped()).toEqual([]);
      } else {
        expect(promptLog()[0]).toContain(next.id);
        expect(await skipped()).toEqual([]);
      }
      expect(asked).toBe(1);
    }, 60_000);
  });

  it("历史反应同时交给预筛和 Agent", async () => {
    probability = 0.9;
    const at = new Date(Date.now() - 72 * 3600_000).toISOString();
    await run(app.db, "insert into runs(id,kind,status,title,created_at) values('history','heartbeat','done','以前的巡检',?)", at);
    for (let i = 0; i < 5; i++) await run(app.db, "insert into notifications(id,at,title,body,context,outcome,outcome_at) values(?,?,?,'',?,'unread',?)", `old${i}`, at, "以前的提醒", JSON.stringify({ runId: "history" }), at);
    await tick();
    const sentence = "近 30 天发了 5 条：本人处理了 0 条，本人先一步已经知道 0 条，只看了 0 条，没看 5 条，表示过反感 0 条";
    expect(gateBody).toContain("本人对以往巡检提醒的反应"); expect(gateBody).toContain(sentence);
    expect(promptLog()[0]).toContain("本人对以往提醒的反应"); expect(promptLog()[0]).toContain(sentence);
  }, 60_000);

  it("同一件事近一天已经告诉过本人时，任务里带出那条通知和本人的反应，不在“上次巡检以来”里再列一遍", async () => {
    probability = 0.9;
    const item = (await one<{ id: string }>(app.db, "select id from items where status != 'done' and title = '等待审计材料'"))!;
    const n = await notify(app, { userId: "owner", title: "等待审计材料：小王说周五前给不了", body: "小王在群里说审计材料要到下周二。\n原话见群聊。", entity: "item", entityId: item.id, sourceRefs: [], graceDone: true }, { push: false });
    await run(app.db, "update notifications set at = ?, read_at = ? where id = ?", new Date(Date.now() - 3 * 3600_000).toISOString(), new Date(Date.now() - 2 * 3600_000).toISOString(), n.id);
    await notify(app, { userId: "owner", title: "周报已生成", body: "可以去看了。" }, { push: false });
    await tick();
    const task = promptLog()[0];
    expect(task).toContain("最近 24 小时已经告诉过本人的（关于下面这些事项，最新的在前，括号里是本人的反应。说过的不再说；要再提，写清和上次相比变了什么）：");
    expect(task).toContain(`${item.id}「等待审计材料：小王说周五前给不了」：小王在群里说审计材料要到下周二。（只在网页通知里；本人已读`);
    expect(task.split("等待审计材料：小王说周五前给不了")).toHaveLength(2);
    expect(task).toContain("上次巡检以来已经发给本人的通知"); expect(task).toContain("周报已生成");
  }, 60_000);

  it("没有新材料的 tick 仍然释放稍后通知", async () => {
    await run(app.db, "update sources set updated_at = ? where id = ?", new Date(Date.now() - 72 * 3600_000).toISOString(), sourceId);
    app.config.notify.laterTimes = ["00:00"];
    const delivered: string[] = [];
    addNotificationSink((n) => { if (n.title === "后台查询已完成") delivered.push(n.id); });
    const held = await notify(app, { userId: "owner", title: "后台查询已完成", urgency: "later" });
    expect(delivered).toEqual([]);
    await tick();
    expect(asked).toBe(0); expect(delivered).toEqual([held.id]);
    expect((await one<{ held: number | null }>(app.db, "select json_extract(context, '$.held') held from notifications where id = ?", held.id))?.held).toBeNull();
  }, 60_000);

  it("聊天整理任务带上这个会话以往提醒的反应", async () => {
    const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_context", title: "项目 A 会话", text: "需要核对退款口径。" });
    const at = new Date(Date.now() - 72 * 3600_000).toISOString();
    for (let i = 0; i < 5; i++) await run(app.db, "insert into notifications(id,at,title,body,context,outcome,outcome_at) values(?,?,?,'',?,'unread',?)", `context${i}`, at, "以前的提醒", JSON.stringify({ sourceRefs: [`src:${chat.id}#L1`] }), at);
    const queued = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理会话", input: { sourceIds: [chat.id] } });
    const done = await waitForRun(app, queued.id);
    expect(done.error).toBeNull();
    expect(promptLog()[0]).toContain("本人对这个会话里以往提醒的反应：近 30 天发了 5 条");
  }, 60_000);

  it("无关材料安静跳过，不启动 Agent，并保存材料 ID", async () => {
    const done = await tick();
    expect(asked).toBe(1);
    expect(done.output).toMatchObject({ quiet: true, gated: true, summary: expect.stringContaining("不用看") });
    expect(promptLog()).toEqual([]);
    expect((await runEvents(app, done.id)).filter((e) => e.type === "prompt" || e.type === "session")).toEqual([]);
    expect(await skipped()).toEqual([sourceId]);
  }, 60_000);

  it.each(["定时", "手动", "直接关注"] as const)("%s 巡检遇到决策模型额度用完：只延后定时的普通材料，不让这批丢失", async mode => {
    try {
      setDecisionFetchForTests(async () => { asked++; return new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }), { status: 429 }); });
      await expect(decide(app, "合成限流样本", { type: "yesno", instructions: "要看吗" }, { task: "heartbeat" })).rejects.toThrow("429");
      if (mode === "直接关注") await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "跟这份材料", sourceRefs: [sourceId] }, "user");
      const queued = await createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检",
        trigger: mode === "手动" ? { via: "member" } : { via: "schedule", source: { kind: "schedule", id: "heartbeat", name: "巡检" } } });
      const done = await waitForRun(app, queued.id);
      expect(done.status).toBe("done");
      expect(asked).toBe(1); // Only the seed reached the provider.
      if (mode === "定时") {
        expect(done.output).toMatchObject({ gated: true, summary: expect.stringContaining("未判") });
        expect(promptLog()).toEqual([]); expect(await skipped()).toContain(sourceId);
      } else { await expectStarted(done.id); expect(done.output.gated).toBeUndefined(); }
    } finally { await clearOutOfQuota(app, "key:d"); }
  }, 60_000);

  it.each(["run", "skip"] as const)("决策模型暂停时，定时巡检按 %s 处理普通材料，下一轮不重读", async onNoJudge => {
    app.config.ai.decision.tasks = { "heartbeat:heartbeat": { onNoJudge } };
    try {
      setDecisionFetchForTests(async () => new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }), { status: 429 }));
      await expect(decide(app, "合成限流样本", { type: "yesno", instructions: "要看吗" }, { task: "heartbeat" })).rejects.toThrow("429");
      const queued = await createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检",
        trigger: { via: "schedule", source: { kind: "schedule", id: "heartbeat", name: "巡检" } } });
      const done = await waitForRun(app, queued.id);
      expect(done.status).toBe("done");
      expect(await skipped()).toEqual([]);
      if (onNoJudge === "run") await expectStarted(done.id);
      else {
        expect(done.output).toMatchObject({ gated: true, summary: expect.stringContaining("跳过") });
        expect(promptLog()).toEqual([]);
      }
      expect((await tick()).output.summary).toBe("没有新动静");
      expect(promptLog()).toHaveLength(onNoJudge === "run" ? 1 : 0);
    } finally {
      delete app.config.ai.decision.tasks;
      await clearOutOfQuota(app, "key:d");
    }
  }, 60_000);

  it("预筛认为要看时启动 Agent，任务列出新材料", async () => {
    probability = 0.9;
    const done = await tick();
    expect(asked).toBe(1);
    await expectStarted(done.id);
    expect(done.output.gated).toBeUndefined();
  }, 60_000);

  it("跳过 13 小时后直接补看，即使没有新材料也带上跳过的材料，结束后清空", async () => {
    await tick();
    expect(await skipped()).toEqual([sourceId]);
    expect(asked).toBe(1);
    await run(app.db, "update kv set value = ? where key = 'heartbeat_sweep_at'", new Date(Date.now() - 13 * 3600_000).toISOString());
    // Ensure the next tick cannot rediscover the skipped source as fresh.
    await run(app.db, "update sources set updated_at = ? where id = ?", new Date(Date.now() - 3600_000).toISOString(), sourceId);
    const done = await tick();
    expect(asked).toBe(1);
    await expectStarted(done.id);
    expect(await skipped()).toEqual([]);
  }, 60_000);

  it("关闭预筛直接启动 Agent，不询问决策模型", async () => {
    app.config.heartbeat.gate = "off";
    const done = await tick();
    expect(asked).toBe(0);
    await expectStarted(done.id);
  }, 60_000);

  it("补看积累超过 60 份时，不丢弃尚未交给助手的材料", async () => {
    const ids = [sourceId];
    for (let i = 0; i < 60; i++) ids.push((await upsertSource(app, {
      spaceId: "personal", kind: "doc", uri: `doc:skipped-${i}`, title: `待补看材料 ${i}`, text: "待补看。",
    })).id);
    await run(app.db, "update sources set updated_at = ? where deleted_at is null", new Date(Date.now() - 3600_000).toISOString());
    for (const [key, value] of [
      ["heartbeat_at", new Date().toISOString()],
      ["heartbeat_skipped", JSON.stringify(ids)],
      ["heartbeat_sweep_at", new Date(Date.now() - 13 * 3600_000).toISOString()],
    ]) await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);
    await tick();
    expect(asked).toBe(0);
    expect(promptLog()).toHaveLength(1);
    const task = promptLog()[0];
    const pending: string[] = await skipped();
    // A batch limit may defer sources, but must retain those not included in the task.
    expect(ids.filter((id) => !task.includes(id) && !pending.includes(id))).toEqual([]);
  }, 60_000);

  it("76 同时到的材料按更新时间和 ID 跨批，先读到的下一轮不重读", async () => {
    app.config.heartbeat.gate = "off";
    const ids = [sourceId];
    for (let i = 0; i < 75; i++) ids.push((await upsertSource(app, {
      spaceId: "personal", kind: "doc", uri: `doc:burst-${i}`, title: `新材料 ${i}`, text: "待查看。",
    })).id);
    await run(app.db, "update sources set updated_at = ? where deleted_at is null", new Date(Date.now() - 10_000).toISOString());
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
    const seed = (label: string, age: number, n: number) => seqMap(Array.from({ length: n }), async (_, i) => {
      const { id } = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `doc:mixed-${label}-${i}`, title: `${label}${i}`, text: "待看。" });
      await run(app.db, "update sources set updated_at=? where id=?", new Date(at - age).toISOString(), id);
      return id;
    });
    const newIds = [sourceId, ...await seed("新材料", 1000, 30)];
    const deferredIds = await seed("到期补看", 60_000, 35);
    for (const [key, value] of [
      ["heartbeat_at", new Date(at - 5000).toISOString()],
      ["heartbeat_sweep_at", new Date(at - 13 * 3600_000).toISOString()],
      ["heartbeat_skipped", JSON.stringify(deferredIds)],
    ]) await run(app.db, "insert into kv(key,value) values(?,?)", key, value);
    await tick(); await tick();
    const [first, second] = promptLog();
    const count = (task: string, ids: string[]) => ids.filter(id => task.includes(`- ${id} personal:`)).length;
    expect([count(first, newIds), count(first, deferredIds)]).toEqual([30, 30]);
    expect([count(second, newIds), count(second, deferredIds)]).toEqual([1, 5]);
    expect(await skipped()).toEqual([]);
    expect(asked).toBe(0);
  }, 60_000);

  it("Agent 失败或提前截断不确认材料；旧诊断时钟更新也不影响下轮接着处理", async () => {
    app.config.heartbeat.gate = "off";
    await run(app.db, "update sources set updated_at=? where id=?", new Date(Date.now() - 20_000).toISOString(), sourceId);
    const stopped = vi.spyOn(roles, "agent").mockRejectedValueOnce(new Error("合成失败")).mockResolvedValueOnce({
      text: "只处理了部分", stopReason: "max_tokens", agent: "fake", profileId: "fake", ai: { profile: "fake" },
    });
    try {
      const first = await createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检" });
      await expect(waitForRun(app, first.id)).resolves.toMatchObject({ status: "failed", error: "合成失败" });
      const point = async () => (await one<{ value: string }>(app.db, "select value from kv where key='heartbeat_source_cursor'"))?.value;
      const pending = await point();
      expect(pending).toContain("until");
      const incomplete = await tick();
      expect(incomplete.output.summary).toContain("保留本批");
      expect(await point()).toEqual(pending);
      expect(stopped.mock.calls.at(-1)?.[3]).toContain(sourceId);
      expect(promptLog()).toEqual([]);
    } finally { stopped.mockRestore(); }
    const done = await tick();
    await expectStarted(done.id);
    await tick();
    expect(promptLog()).toHaveLength(1);
  }, 60_000);


  it.each(["范围", "版本"])("Agent 交回时 %s 已变，不提交旧的材料批次", async (changed) => {
    app.config.heartbeat.gate = "off";
    await run(app.db, "update sources set updated_at=? where id=?", new Date(Date.now() - 2000).toISOString(), sourceId);
    const mock = vi.spyOn(roles, "agent").mockImplementationOnce(async ctx => {
      if (changed === "范围") await run(app.db, "update runs set scope='[]' where id=?", ctx.run.id);
      else await run(app.db, "update sources set hash='synthetic-next-revision' where id=?", sourceId);
      return { text: "处理了原来那一版", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
    });
    try { await tick(); } finally { mock.mockRestore(); }
    const pending = (await one<{ value: string }>(app.db, "select value from kv where key='heartbeat_source_cursor'"))?.value;
    expect(pending).toContain("until");
    await expectStarted((await tick()).id);
  }, 60_000);

  async function burst(n: number) {
    const ids = await seqMap(Array.from({ length: n }), async (_, i) => (await upsertSource(app, {
      spaceId: "personal", kind: "doc", uri: `doc:budget-${i}`, title: `批次测试 ${i}`, text: "虚构材料。",
    })).id);
    return ids;
  }
});
