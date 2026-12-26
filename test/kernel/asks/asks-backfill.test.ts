import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMemoryAsks, remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { askCandidates, backfillAsks, planAsksBackfill, scheduleAsksBackfill } from "../../../src/context/search/asks/asks-backfill.ts";
import { ensureDefaultSchedules, listSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { cancelRun, getRun, ResumeRunAt, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { zonedParts, zoneMidnight } from "../../../src/core/util.ts";
vi.mock("../../../src/kernel/agent/run/runner.ts", () => ({ runRole: vi.fn() }));

const seed = (app: Awaited<ReturnType<typeof testApp>>, n: number, spaceId = "personal") => seqMap(Array.from({ length: n }), (_, i) => remember(app, { spaceId, kind: "experience", subject: `协议 ${i}`, content: "核对注册信息", createdBy: "user" }));
describe("question backfill", () => {
  it("defaults off, batches at most 20 in one space, and caps all entry points at five batches per local day", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    expect((await listSchedules(app)).find(s => s.id === "asks-backfill")?.enabled).toBe(false);
    await seed(app, 105);
    const before = await all(app.db, "select * from kv");
    expect(await askCandidates(app)).toHaveLength(20);
    const preview = execFileSync(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "asks-backfill", "--limit", "40", "--dry-run"], { encoding: "utf8" });
    expect(JSON.parse(preview).map((c: { target: string }) => c.target)).toEqual((await planAsksBackfill(app, { limit: 40 })).flat().map(c => c.target));
    expect(JSON.parse(preview)).toHaveLength(40);
    const alias = execFileSync(process.execPath, ["src/cli.ts", "--home", app.home, "asks", "backfill", "--limit", "40", "--dry-run"], { encoding: "utf8" });
    expect(JSON.parse(alias)).toEqual(JSON.parse(preview));
    expect(await all(app.db, "select * from kv")).toEqual(before);
    expect(await all(app.db, "select id from runs")).toEqual([]);
    const requested = await scheduleAsksBackfill(app, { limit: 40 });
    expect(requested.flatMap(j => j.input.targets as string[])).toEqual(JSON.parse(preview).map((c: { target: string }) => c.target));
    const jobs = [...requested, ...await scheduleAsksBackfill(app)];
    expect(jobs).toHaveLength(5);
    expect(jobs.every(j => (j.input.targets as string[]).length === 20)).toBe(true);
    expect(new Set(jobs.flatMap(j => j.input.targets as string[])).size).toBe(100);
    expect(await scheduleAsksBackfill(app, { limit: 20 })).toEqual([]);
    expect(await planAsksBackfill(app, { limit: 40 })).toEqual([]);
    // A different local day resets the count, including time zones ahead of UTC.
    app.config.timezone = "Asia/Tokyo";
    const next = new Date(zoneMidnight(zonedParts(Date.now(), app.config.timezone).date, app.config.timezone).getTime() + 86400000).toISOString();
    expect((await scheduleAsksBackfill(app, { at: next, limit: 20 }))[0].input.targets).toHaveLength(5);
    app.db.close();
  });

  it.each([{ limit: 5, sizes: [5] }, { limit: 25, sizes: [20, 5] }])("limits all selected objects to $limit and previews the same targets", async ({ limit, sizes }) => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    await seed(app, 45);
    const before = await all(app.db, "select * from kv");
    const preview = await planAsksBackfill(app, { limit });
    expect(preview.map(batch => batch.length)).toEqual(sizes);
    expect(await all(app.db, "select * from kv")).toEqual(before);
    expect(await all(app.db, "select id from runs")).toEqual([]);
    const jobs = await scheduleAsksBackfill(app, { limit });
    expect(jobs.map(j => j.input.targets)).toEqual(preview.map(batch => batch.map(c => c.target)));
    app.db.close();
  });

  it("truncates the requested total to the remaining daily run capacity", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    await seed(app, 105);
    expect(await scheduleAsksBackfill(app, { limit: 80 })).toHaveLength(4);
    const preview = await planAsksBackfill(app, { limit: 25 });
    expect(preview.map(batch => batch.length)).toEqual([20]);
    const jobs = await scheduleAsksBackfill(app, { limit: 25 });
    expect(jobs.map(j => j.input.targets)).toEqual(preview.map(batch => batch.map(c => c.target)));
    expect(await planAsksBackfill(app, { limit: 5 })).toEqual([]);
    expect(await scheduleAsksBackfill(app, { limit: 5 })).toEqual([]);
    app.db.close();
  });

  it("prioritizes unopened/uncited objects then recent updates, excludes existing asks and inactive memories", async () => {
    const app = await testApp();
    const [unread, used, known, inactive] = await seed(app, 4);
    const page = await writePage(app, "personal", "guide", { meta: { title: "服务协议" }, body: "检查声明" }, { commit: false });
    await run(app.db, "update memories set updated_at='2026-01-01' where id=?", unread.id);
    await run(app.db, "update pages set updated_at='2026-02-01' where id=?", page.id);
    await run(app.db, "insert into memory_recalls(memory_id,at,used) values(?,?,1)", used.id, new Date().toISOString());
    await addMemoryAsks(app, known.id, ["按钮没有反应怎么办"]);
    await run(app.db, "update memories set status='retracted' where id=?", inactive.id);
    expect((await askCandidates(app)).map(c => c.target)).toEqual([`page:${page.id}`, `mem:${unread.id}`, `mem:${used.id}`]);
    await run(app.db, "insert into page_reads(space_id,slug,day,n) values('personal','guide',date('now'),1)");
    expect((await askCandidates(app))[0].target).toBe(`mem:${unread.id}`);
    app.db.close();
  });

  it("prioritizes an unopened page linked from the homepage over a newer frequently read page", async () => {
    const app = await testApp();
    const cold = await writePage(app, "personal", "cold", { meta: { title: "旧协议" }, body: "检查声明" }, { commit: false });
    const read = await writePage(app, "personal", "read", { meta: { title: "常读协议" }, body: "检查声明" }, { commit: false });
    await writePage(app, "personal", "index", { meta: { title: "首页", asks: ["有哪些服务协议"] }, body: "[[cold]]" }, { commit: false });
    expect(await one(app.db, "select to_id from page_links where to_id=?", cold.id)).toBeTruthy();
    await run(app.db, "update pages set updated_at='2026-01-01' where id=?", cold.id);
    await run(app.db, "update pages set updated_at='2026-02-01' where id=?", read.id);
    await run(app.db, "insert into page_reads(space_id,slug,day,n) values('personal','read',date('now'),50)");
    expect((await askCandidates(app, "personal")).map(c => c.target)).toEqual([`page:${cold.id}`, `page:${read.id}`]);
    app.db.close();
  });

  it("keeps recalled but uncited memories in the priority group", async () => {
    const app = await testApp();
    const [recalled, untouched, cited] = await seed(app, 3);
    for (const [i, memory] of [untouched, recalled, cited].entries())
      await run(app.db, "update memories set updated_at=? where id=?", `2026-01-0${i + 1}`, memory.id);
    await run(app.db, "insert into memory_recalls(memory_id,at,used,purpose) values(?,datetime('now'),0,'answer')", recalled.id);
    await run(app.db, "insert into memory_recalls(memory_id,at,used,purpose) values(?,datetime('now'),1,'answer')", cited.id);
    const candidates = await askCandidates(app, "personal");
    expect(candidates.map(c => c.target)).toEqual([`mem:${recalled.id}`, `mem:${untouched.id}`, `mem:${cited.id}`]);
    expect(candidates[0]).toMatchObject({ opened: 1, cited: 0 });
    app.db.close();
  });

  it("prioritizes objects unused for 30 days and counts usage on the boundary", async () => {
    const app = await testApp();
    const pages = await seqMap(["old-page", "recent-page", "boundary-page"], slug => writePage(app, "personal", slug,
      { meta: { title: slug }, body: "检查声明" }, { commit: false }));
    const mems = await seed(app, 3);
    for (const [i, days] of [31, 1, 30].entries()) {
      await run(app.db, "insert into page_reads(space_id,slug,day,n) values('personal',?,date('now',? || ' day'),1)", pages[i].slug, -days);
      await run(app.db, "insert into memory_recalls(memory_id,at,used,purpose) values(?,strftime('%Y-%m-%dT%H:%M:%fZ','now',? || ' day'),1,'answer')", mems[i].id, -days);
      // Let recently used objects be newer: only the 30-day window can put cold ones first.
      await run(app.db, "update pages set updated_at=? where id=?", `2026-01-0${i + 1}`, pages[i].id);
      await run(app.db, "update memories set updated_at=? where id=?", `2026-02-0${i + 1}`, mems[i].id);
    }
    const candidates = await askCandidates(app, "personal");
    expect(candidates.slice(0, 2).map(c => c.target)).toEqual([`mem:${mems[0].id}`, `page:${pages[0].id}`]);
    expect(candidates.find(c => c.target === `page:${pages[2].id}`)?.opened).toBe(1);
    expect(candidates.find(c => c.target === `mem:${mems[0].id}`)).toMatchObject({ opened: 0, cited: 0 });
    expect(candidates.find(c => c.target === `mem:${mems[1].id}`)).toMatchObject({ opened: 1, cited: 1 });
    app.db.close();
  });

  it("keeps pages and memories eligible after two queued batches are cancelled before starting", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    await run(app.db, "update schedules set config=? where id='asks-backfill'", JSON.stringify({ batchesPerDay: 9 }));
    await seed(app, 30);
    for (let i = 0; i < 30; i++) await writePage(app, "personal", `guide-${i}`,
      { meta: { title: `服务协议 ${i}` }, body: "检查声明" }, { commit: false });
    const expected = await planAsksBackfill(app, { limit: 60 });
    for (let i = 0; i < 2; i++) {
      const jobs = await scheduleAsksBackfill(app, { limit: 60 });
      expect(jobs.map(j => j.input.targets)).toEqual(expected.map(batch => batch.map(c => c.target)));
      expect(await planAsksBackfill(app, { limit: 60 })).toEqual([]);
      for (const job of jobs) {
        expect(await cancelRun(app, job.id)).toMatchObject({ status: "cancelled", startedAt: null });
      }
      expect(await all(app.db, "select value from kv where key like 'asks_backfill:%' order by rowid"))
        .toEqual(jobs.flatMap(job => (job.input.targets as string[]).map(() => ({ value: JSON.stringify({ runId: job.id }) }))));
    }
    expect(await planAsksBackfill(app, { limit: 60 })).toEqual(expected);
    app.db.close();
    const reopened = await testApp(app.home);
    expect(await planAsksBackfill(reopened, { limit: 60 })).toEqual(expected);
    reopened.db.close();
  });

  it("skips after two unsuccessful batches across restarts and respects the configured daily cap and space", async () => {
    const app = await testApp();
    await ensureDefaultSchedules(app);
    await run(app.db, "update schedules set config=? where id='asks-backfill'", JSON.stringify({ batchesPerDay: 6 }));
    await createSpace(app, { id: "team", name: "项目 A" });
    const [m] = await seed(app, 1, "team");
    await seed(app, 1);
    for (let i = 0; i < 2; i++) {
      const jobs = await scheduleAsksBackfill(app, { spaceId: "team", limit: 20 });
      expect(jobs).toHaveLength(1);
      expect(jobs[0].input.targets).toEqual([`mem:${m.id}`]);
      expect(await scheduleAsksBackfill(app, { spaceId: "team" })).toEqual([]);
      const ctx = { app, run: jobs[0], signal: new AbortController().signal, event: () => {} } as unknown as RunContext;
      if (i === 0) {
        vi.mocked(runRole).mockImplementationOnce(async (_app, input) => {
          input.onEvent?.({ type: "session", sessionId: "test-session", resumed: false });
          throw new Error("model failed");
        });
        await expect(backfillAsks(ctx)).rejects.toThrow("model failed");
      } else {
        vi.mocked(runRole).mockResolvedValueOnce({ text: "无可补充的问法" } as Awaited<ReturnType<typeof runRole>>);
        await backfillAsks(ctx);
      }
      expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:mem:${m.id}`))!.value))
        .toEqual({ attempts: i + 1, runId: jobs[0].id });
      await run(app.db, "update runs set status=? where id=?", i ? "done" : "failed", jobs[0].id);
    }
    expect(await askCandidates(app, "team")).toEqual([]);
    expect((await one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:mem:${m.id}`))?.value).toContain('"attempts":2');
    app.db.close();
    const reopened = await testApp(app.home);
    expect(await askCandidates(reopened, "team")).toEqual([]);
    expect(await askCandidates(reopened)).toHaveLength(1);
    reopened.db.close();
  });

  it.each([false, true])("does not count a cancelled running role (throws: %s), preserving earlier attempts", async throws => {
    const app = await testApp();
    const [m] = await seed(app, 1);
    const key = `asks_backfill:mem:${m.id}`;
    await run(app.db, "insert into kv(key,value) values(?,?)", key, JSON.stringify({ attempts: 1 }));
    for (let i = 0; i < 2; i++) {
      const job = (await scheduleAsksBackfill(app))[0];
      await run(app.db, "update runs set status='running' where id=?", job.id);
      expect(await askCandidates(app)).toEqual([]);
      const controller = new AbortController();
      vi.mocked(runRole).mockImplementationOnce(async (_app, input) => {
        input.onEvent?.({ type: "session", sessionId: "test-session", resumed: false });
        controller.abort();
        if (throws) throw new Error("cancelled");
        return { text: "已停止" } as Awaited<ReturnType<typeof runRole>>;
      });
      const result = backfillAsks({ app, run: job, signal: controller.signal, event: () => {} } as unknown as RunContext);
      if (throws) await expect(result).rejects.toThrow("cancelled");
      else await result;
      expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", key))!.value))
        .toEqual({ attempts: 1, runId: job.id });
      await run(app.db, "update runs set status='cancelled' where id=?", job.id);
    }
    expect((await planAsksBackfill(app)).flat().map(c => c.target)).toEqual([`mem:${m.id}`]);
    app.db.close();
  });

  it("does not count a failure while waiting for model capacity before a session starts", async () => {
    const app = await testApp();
    const [m] = await seed(app, 1);
    const job = (await scheduleAsksBackfill(app))[0];
    const ctx = { app, run: job, signal: new AbortController().signal, event: vi.fn() } as unknown as RunContext;
    vi.mocked(runRole).mockImplementationOnce(async (_app, input) => {
      input.onEvent?.({ type: "status", text: "等模型空位" });
      throw new Error("等待模型空位超时（排队）");
    });
    await expect(backfillAsks(ctx)).rejects.toThrow("等待模型空位超时");
    await run(app.db, "update runs set status='failed' where id=?", job.id);
    expect((await askCandidates(app)).map(c => c.target)).toEqual([`mem:${m.id}`]);
    expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:mem:${m.id}`))!.value))
      .toEqual({ runId: job.id });
    app.db.close();
  });

  it("does not count a started model that is put back in the queue", async () => {
    const app = await testApp();
    const [m] = await seed(app, 1);
    const job = (await scheduleAsksBackfill(app))[0];
    vi.mocked(runRole).mockImplementationOnce(async (_app, input) => {
      input.onEvent?.({ type: "prompt", systemSent: true, via: "message", instructions: 0, message: 10 });
      throw new ResumeRunAt(Date.now() + 30_000);
    });
    await expect(backfillAsks({ app, run: job, signal: new AbortController().signal, event: () => {} } as unknown as RunContext))
      .rejects.toBeInstanceOf(ResumeRunAt);
    await cancelRun(app, job.id);
    expect((await askCandidates(app)).map(c => c.target)).toEqual([`mem:${m.id}`]);
    expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:mem:${m.id}`))!.value))
      .toEqual({ runId: job.id });
    app.db.close();
  });

  it("runs the reader/writer role in one space and limits add_asks to this batch", async () => {
    const app = await testApp();
    const [m] = await seed(app, 1);
    const job = (await scheduleAsksBackfill(app, { limit: 20 }))[0];
    const [outside] = await seed(app, 1);
    const ctx = { app, runId: job.id, spaceId: "personal", spaces: ["personal"], tools: new Set(["add_asks"]), actor: "agent" as const, userId: "owner" };
    vi.mocked(runRole).mockImplementationOnce(async (_app, input) => {
      expect(input).toMatchObject({ role: "asks-writer", spaces: ["personal"], readScope: ["personal"] });
      expect(input.task).toContain(`mem:${m.id}`);
      expect((await callTool(ctx, "add_asks", { target: `mem:${outside.id}`, asks: ["按钮为何没反应"] })).isError).toBe(true);
      expect((await callTool(ctx, "add_asks", { target: `mem:${m.id}`, asks: ["按钮为何没反应"] })).isError).toBe(false);
      return { text: "已补写问法" } as Awaited<ReturnType<typeof runRole>>;
    });
    const result = await backfillAsks({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event: () => {} } as unknown as RunContext);
    expect(result).toMatchObject({ quiet: true, written: 1, attempted: 1 });
    app.db.close();
  });
});
