import { describe, expect, it, onTestFinished, vi } from "vitest";
import { dreamSince, dreamStockBatch } from "../../../src/kernel/agent/jobs.ts";
import { createRun, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../src/core/db.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { studyBrief } from "../../../src/loops/studies/study-brief.ts";
import { CATCH_UP_WITHIN_MS, catchUpSchedules, ensureDefaultSchedules, listSchedules, registerScheduleKind, upsertSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { digestExperienceCount, digestMergeGroups, digestMergeText } from "../../../src/context/memory/digest-merge.ts";
import { reindexMemory } from "../../../src/context/memory/store.ts";
import { pack } from "../../../src/context/search/vectors/vector-codec.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

const vec = (...xs: number[]) => {
  const v = new Float32Array(xs);
  const n = Math.hypot(...xs) || 1;
  return pack(v.map((x) => x / n));
};

describe("daily brief study rounds", () => {
  const since = "2026-11-01T00:00:00.000Z", ended = "2026-11-02T00:00:00.000Z";
  async function setup(study = true) {
    const app = await testApp();
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例商城研究" }, "user");
    const definition = { id: "demo", name: "示例流程", stages: [{ id: "plan", name: "方向", by: { run: {} }, ...(study ? { tools: ["propose_directions"] } : {}) }] };
    await run(app.db, "insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at) values(?,'demo',?,'2026-10-30T00:00:00.000Z','owner',?)", item.id, JSON.stringify(definition), since);
    await run(app.db, "insert into kv(key,value) values('brief_at',?)", since);
    const close = () => run(app.db, "insert into item_flow_rounds(item_id,started_at,round,ended_at,stages,updated_at) values(?,'2026-10-30T00:00:00.000Z',1,?,'[]',?)", item.id, ended, ended);
    const d = `d-${item.id}`;
    await run(app.db, "insert into study_directions(id,item_id,round,goal,approach,acceptance,state,created_at,updated_at) values(?,?,1,'验证退款边界','逐项执行','结果可复现','done',?,?)", d, item.id, since, ended);
    await run(app.db, "insert into study_directions(id,item_id,round,goal,approach,acceptance,state,created_at,updated_at) values(?,?,2,'下一轮目标','逐项执行','结果可复现','proposed',?,?)", `next-${d}`, item.id, ended, ended);
    for (const [i, result] of ["passed", "failed", "blocked", "unclear"].entries())
      await run(app.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",result,state,created_at,updated_at) values(?,?,?,1,?,'退款','执行',?,'reported',?,?)`, `t-${i}`, item.id, d, i, result, since, ended);
    for (let i = 0; i < 7; i++)
      await run(app.db, "insert into study_findings(id,item_id,kind,title,repro,trials,state,round,flow_started_at,created_at,updated_at) values(?,?,'defect',?,'复现步骤','[]',?,1,'2026-10-30T00:00:00.000Z',?,?)", `f-${i}`, item.id, `边界发现 ${i}`, i < 2 ? "confirmed" : i === 2 ? "rejected" : i === 3 ? "later" : "new", since, ended);
    return { app, item, close };
  }
  it("结束一轮才给简报事实，五条发现之后给余数；同一轮只进一次", async () => {
    const { app, item, close } = await setup();
    const tasks: string[] = [];
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      expect(input.role).toBe("brief");
      expect(loadRole("brief", app).tools).not.toContain("read_ledger");
      expect(input.addTools ?? []).not.toContain("read_ledger");
      tasks.push(input.task);
      return { text: "简报已完成", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    const brief = async () => {
      const r = await createRun(app, { userId: "owner", kind: "brief", title: "每日简报", spaceId: "personal" });
      return __testHandlers.get("brief")!({ app, run: r, signal: new AbortController().signal, event() {}, output() {} });
    };
    try {
      expect(await studyBrief(app, since, ended)).toBe("");
      await close(); await brief();
      const task = tasks[0];
      expect(task).toContain("## 上一轮的探索");
      expect(task).toContain(`[${item.title}](#/items/${item.id}) · 第 1 轮`);
      expect(task).toContain("方向（目标）：验证退款边界");
      expect(task).toContain("通过 1；没通过 1；跑不了 1；说不清 1");
      expect(task).toContain("边界发现 4；另有 2 条");
      expect(task).not.toContain("边界发现 5");
      expect(task).toContain("4 条发现还没判定（含以后再说）；有方向等着选");
      expect((await one<{ value: string }>(app.db, "select value from kv where key='brief_at'"))!.value > ended).toBe(true);
      await brief();
      expect(tasks[1]).not.toContain("上一轮的探索");
      expect(await studyBrief(app, ended, ended)).toBe("");
    } finally { fake.mockRestore(); app.db.close(); }
  });
  it("没结束的轮次、非研究流程和其他本人的事项都不加入探索", async () => {
    const f = await setup(false);
    try {
      await f.close(); expect(await studyBrief(f.app, since, ended)).toBe("");
      await run(f.app.db, "update item_flows set definition=?", JSON.stringify({ stages: [{ by: { object: "trials" } }] }));
      expect(await studyBrief(f.app, since, ended)).toContain("上一轮的探索");
      await run(f.app.db, "update items set user_id='other'");
      expect(await studyBrief(f.app, since, ended)).toBe("");
    } finally { f.app.db.close(); }
  });
  it("简报生成失败不推进边界，期间结束的下一轮留给下一份", async () => {
    const { app, close } = await setup(); await close();
    const fake = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("test failure"));
    try {
      const r = await createRun(app, { userId: "owner", kind: "brief", title: "每日简报", spaceId: "personal" });
      await expect(__testHandlers.get("brief")!({ app, run: r, signal: new AbortController().signal, event() {}, output() {} })).rejects.toThrow("test failure");
      expect((await one<{ value: string }>(app.db, "select value from kv where key='brief_at'"))!.value).toBe(since);
      expect(await studyBrief(app, since, "2026-11-01T12:00:00.000Z")).toBe("");
      expect(await studyBrief(app, since, ended)).toContain("第 1 轮");
    } finally { fake.mockRestore(); app.db.close(); }
  });
});

describe("nightly dream", () => {
  it("looks back a week the first time, then from the last dream", async () => {
    const app = await testApp();
    const first = Date.parse(await dreamSince(app));
    expect(Math.abs(first - (Date.now() - 7 * 86400_000))).toBeLessThan(60_000);
    await run(app.db, "insert into kv(key,value) values('dream_at', '2026-10-01T00:00:00.000Z')");
    expect(await dreamSince(app)).toBe("2026-10-01T00:00:00.000Z");
  });

  it("is on for a new library and keeps an existing library's choice", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    expect((await listSchedules(app)).find((s) => s.id === "dream")!.enabled).toBe(true);
    await run(app.db, "update schedules set enabled = 0 where id = 'dream'");
    await ensureDefaultSchedules(app);
    expect((await listSchedules(app)).find((s) => s.id === "dream")!.enabled).toBe(false);
  });

  it("finds the bulk digest's experiences that say nearly the same, across originals, a few groups a night", async () => {
    const app = await testApp();
    const a = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "a.md", title: "退款流程", text: "x" });
    const b = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "b.md", title: "发布手册", text: "y" });
    const c = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "c.md", title: "退款 FAQ", text: "z" });
    const digest = await createRun(app, { userId: "owner", kind: "digest", spaceId: "personal", title: "整理存量" });
    const ingest = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理新材料" });
    let n = 0;
    const mem = async (src: string, runId: string, embedding: Uint8Array, kind = "experience") => {
      const id = `m_${++n}`;
      await run(
        app.db,
        "insert into memories(id, space_id, kind, content, source_refs, created_at, updated_at, run_id) values(?,?,?,?,?,?,?,?)",
        id, "personal", kind, `经验 ${n}`, JSON.stringify([`src:${src}#L1`]), new Date(Date.now() + n).toISOString(), new Date().toISOString(), runId,
      );
      await reindexMemory(app, id);
      await run(app.db, "update search_rows set embedding = ? where item = ?", embedding, id);
    };
    // Original a: three close, one far; original b: two close; an ingest one and a fact are left alone.
    await mem(a.id, digest.id, vec(1, 0, 0));
    await mem(a.id, digest.id, vec(0.98, 0.1, 0));
    await mem(a.id, digest.id, vec(0.97, 0.05, 0.1));
    await mem(a.id, digest.id, vec(0, 0, 1));
    await mem(b.id, digest.id, vec(0, 1, 0));
    await mem(b.id, digest.id, vec(0.05, 1, 0));
    await mem(a.id, ingest.id, vec(1, 0, 0));
    await mem(a.id, digest.id, vec(1, 0, 0), "fact");
    // Another original saying the same joins the first group.
    await mem(c.id, digest.id, vec(0.99, 0, 0.05));
    expect(await digestExperienceCount(app)).toBe(7);
    const groups = await digestMergeGroups(app);
    expect(groups.map((g) => [g.sources.map((x) => x.title), g.memories.map((m) => m.id)])).toEqual([
      [["退款流程", "退款 FAQ"], ["m_1", "m_2", "m_3", "m_9"]],
      [["发布手册"], ["m_5", "m_6"]],
    ]);
    expect(await digestMergeGroups(app, { groups: 1 })).toHaveLength(1);
    const text = await digestMergeText(app);
    expect(text).toMatch(/还有 7 条有效/);
    expect(text).toMatch(/第 1 组（材料：src:.*「退款流程」、src:.*「退款 FAQ」）/);
    // Merged ones drop out; without vectors the same original is enough.
    await run(app.db, "update memories set status = 'superseded' where id in ('m_2','m_3','m_6','m_9')");
    await run(app.db, "update search_rows set embedding = null");
    expect((await digestMergeGroups(app)).map((g) => g.memories.map((m) => m.id))).toEqual([["m_1", "m_4"]]);
  });

  it("walks the older memories a batch a night and starts over after the newest", async () => {
    const app = await testApp();
    const since = "2026-11-01T00:00:00.000Z";
    for (let i = 1; i <= 5; i++)
      await run(app.db, "insert into memories(id, space_id, kind, content, created_at, updated_at) values(?,?,?,?,?,?)", `m_${i}`, "personal", "fact", `事实 ${i}`, `2026-10-0${i}T00:00:00.000Z`, `2026-10-0${i}T00:00:00.000Z`);
    // Changed since the last dream: that night's own list has it, not the walk.
    await run(app.db, "update memories set updated_at = '2026-11-02T00:00:00.000Z' where id = 'm_3'");
    await run(app.db, "insert into memories(id, space_id, kind, content, status, created_at, updated_at) values('m_x','personal','fact','撤回的','retracted','2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z')");
    expect(await dreamStockBatch(app, since, 2)).toEqual({ ids: ["m_1", "m_2"], total: 4 });
    expect((await dreamStockBatch(app, since, 2)).ids).toEqual(["m_4", "m_5"]);
    expect((await dreamStockBatch(app, since, 2)).ids).toEqual(["m_1", "m_2"]);
  });
});

describe("missed schedules", () => {
  it("makes up a daily task the timer missed, once, and leaves frequent, new and long-missed ones", async () => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    app.config.timezone = "Asia/Shanghai";
    const fired: string[] = [];
    registerScheduleKind("test-nightly", (_app, s) => fired.push(s.id));
    await upsertSchedule(app, { id: "nightly", kind: "test-nightly", cron: "30 3 * * *", enabled: true });
    await upsertSchedule(app, { id: "often", kind: "test-nightly", cron: "*/10 * * * *", enabled: true });
    await upsertSchedule(app, { id: "fresh", kind: "test-nightly", cron: "30 3 * * *", enabled: true });
    await run(app.db, "update schedules set last_run_at = '2026-11-07T19:30:00.800Z' where id in ('nightly','often')");
    // 03:30 Shanghai on 11-09 is 19:30Z on 11-08. Within the timer's own minute and a half: left to it.
    expect(await catchUpSchedules(app, new Date("2026-11-08T19:30:40Z"))).toEqual([]);
    expect(await catchUpSchedules(app, new Date("2026-11-08T19:35:00Z"))).toEqual(["nightly"]);
    expect(fired).toEqual(["nightly"]);
    expect(await catchUpSchedules(app, new Date("2026-11-08T19:36:00Z"))).toEqual([]);
    // Missed by more than CATCH_UP_WITHIN_MS: waits for the next night.
    await run(app.db, "update schedules set last_run_at = '2026-11-07T19:30:00.800Z' where id = 'nightly'");
    expect(await catchUpSchedules(app, new Date(Date.parse("2026-11-08T19:30:00Z") + CATCH_UP_WITHIN_MS + 60_000))).toEqual([]);
  });
});
