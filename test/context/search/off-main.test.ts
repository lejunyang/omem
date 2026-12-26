import { afterEach, describe, expect, it, vi } from "vitest";
import { syncChatMembers } from "../../../src/adapters/channels/lark/auth/lark-readers-sync.ts";
import { recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { idleMemoriesAside } from "../../../src/context/search/asks/ask-vectors.ts";
import { backgroundRows, closeReadProcess, readProcess, SearchTimeout } from "../../../src/context/search/read-process.ts";
import { peopleDue } from "../../../src/context/work/work-state-job.ts";
import * as db from "../../../src/core/db.ts";
import { idleMemories } from "../../../src/kernel/agent/run/idle-memories.ts";
import { lessonIdsForTask } from "../../../src/kernel/agent/run/lessons.ts";
import { runPeerCommand } from "../../../src/kernel/peers/peer-exec.ts";
import { settleCodeWorks } from "../../../src/loops/coding/branch/code-branch.ts";
import { insights, readAhead } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

/** Queries over whole tables answer from the read process: the service's own thread keeps running. */
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() { const app = await testApp(); apps.push(app); return app; }
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) { closeReadProcess(app); app.db.close(); }
});
/** The SQL this thread ran itself. */
const here = () => { const all = vi.spyOn(db, "all"); return (part: string) => all.mock.calls.filter(([, sql]) => sql.includes(part)).length; };
/** A trillion combinations, within MySQL's recursion depth. */
const ENDLESS = "with recursive x(n) as (select 1 union all select n+1 from x where n<1000) select max(a.n+b.n+c.n+d.n) from x a cross join x b cross join x c cross join x d";
const sql = (app: Awaited<ReturnType<typeof testApp>>, query: string) => runPeerCommand(app, "sql", { query });

describe("a query from another device", () => {
  it("runs in its own read process and answers with the first 500 rows", async () => {
    const app = await setup();
    await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 周二发布。" });
    const ran = here();
    expect(await sql(app, "select count(*) n from memories")).toEqual([{ n: 1 }]);
    const rows = await sql(app, "with recursive c(n) as (select 1 union all select n + 1 from c where n < 100000) select n from c") as { n: number }[];
    expect(rows).toHaveLength(500);
    expect(rows[499]).toEqual({ n: 500 });
    expect(ran("count(*) n from memories")).toBe(0);
    expect(readProcess(app, "peer-sql").pids).toHaveLength(1);
  });

  it("refuses writes, also those the first look at the text lets through", async () => {
    const app = await setup();
    await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 周二发布。" });
    await expect(sql(app, "delete from memories")).rejects.toMatchObject({ status: 400, message: expect.stringContaining("只允许") });
    await expect(sql(app, "with gone as (select id from memories) delete from memories where id in (select id from gone)")).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^查询失败：/) });
    await expect(sql(app, "select nothing from memories")).rejects.toMatchObject({ status: 400, message: expect.stringContaining("nothing") });
    expect(await sql(app, "select count(*) n from memories")).toEqual([{ n: 1 }]);
  });

  it("stops a query that runs past its time, while this thread goes on, and answers the next one", async () => {
    const app = await setup();
    const lane = readProcess(app, "peer-sql");
    await lane.request({ op: "peer-sql", sql: "select 1 n", limit: 1 }, 30_000);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    try { await expect(lane.request({ op: "peer-sql", sql: ENDLESS, limit: 1 }, 1000)).rejects.toThrow(SearchTimeout); }
    finally { clearInterval(timer); }
    expect(ticks).toBeGreaterThan(5);
    expect(await sql(app, "select 41 + 1 n")).toEqual([{ n: 42 }]);
    vi.spyOn(lane, "request").mockRejectedValueOnce(new SearchTimeout());
    await expect(sql(app, ENDLESS)).rejects.toMatchObject({ status: 504, message: expect.stringContaining("60 秒") });
  });
});

describe("upkeep over whole tables", () => {
  it("does not hold up another upkeep query, a search or a diagnosis", async () => {
    const app = await setup();
    const slow = backgroundRows(app, "slow", ENDLESS, [], 4000).catch((e: Error) => e);
    expect(await backgroundRows(app, "quick", "select 1 n", [], 30_000)).toEqual([{ n: 1 }]);
    expect(await readProcess(app).request({ op: "sql", sql: "select 2 n", params: [] }, 30_000)).toEqual([{ n: 2 }]);
    expect(await slow).toBeInstanceOf(SearchTimeout);
  });

  it("asks for the idle memories there, and starts the run without them when they do not come", async () => {
    const app = await setup();
    app.config.memory.review.enabled = false;
    const told = await remember(app, { spaceId: "personal", kind: "experience", content: "发布前先跑回归测试" });
    const unused = await remember(app, { spaceId: "personal", kind: "experience", content: "周报先写结论" });
    for (let i = 0; i < 20; i++) await recordRecalls(app, [unused.id], { runId: `task-${i}`, via: "lesson" });
    const asOf = new Date().toISOString(), all = [{ id: told.id }, { id: unused.id }];
    const direct = await idleMemories(app.db, all, asOf);
    expect(direct.map(r => r.id)).toEqual([unused.id]);
    const ran = here();
    expect(await idleMemoriesAside(app, all, asOf)).toEqual(direct.map(r => ({ ...r })));
    const task = () => lessonIdsForTask(app, { userId: "owner", role: "assistant", spaceId: "personal", task: "写周报" });
    expect(await task()).toEqual([told.id]);
    expect(ran("from memory_recalls")).toBe(0);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(readProcess(app, "background"), "request").mockRejectedValue(new SearchTimeout());
    expect((await task()).sort()).toEqual([told.id, unused.id].sort());
    expect(warn.mock.calls.some(([text]) => String(text).includes("一直没用上"))).toBe(true);
    // Nothing to ask about: no process for it.
    expect(await idleMemoriesAside(app, [], asOf)).toEqual([]);
  });

  it("counts them ahead of the report, and says so when it could not", async () => {
    const app = await setup();
    const m = await remember(app, { spaceId: "personal", kind: "experience", content: "周报先写结论" });
    for (let i = 0; i < 20; i++) await recordRecalls(app, [m.id], { runId: `task-${i}`, via: "lesson" });
    const ran = here();
    const read = async (from: string) => {
      await readAhead(app, "owner", { from, to: from }, ["knowledge"]);
      return (await insights(app, "owner", { from, to: from }, { sections: ["knowledge"] })).sections[0];
    };
    expect((await read("2026-11-01")).metrics.find(x => x.key === "knowledge:idleMemories")).toMatchObject({ value: 1 });
    expect(ran("having max(used) = 0")).toBe(0);

    const other = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(readProcess(other, "background"), "request").mockRejectedValue(new SearchTimeout());
    await readAhead(other, "owner", { from: "2026-11-01", to: "2026-11-01" }, ["knowledge"]);
    const s = (await insights(other, "owner", { from: "2026-11-01", to: "2026-11-01" }, { sections: ["knowledge"] })).sections[0];
    expect(s.error).toBeUndefined();
    expect(s.notes.join()).toContain("没数出来");
    expect(ran("having max(used) = 0")).toBe(0);
  });

  it("reads who the owner deals with, the work to settle and the chats to sync there", async () => {
    const app = await setup();
    const ran = here();
    const asked = vi.spyOn(readProcess(app, "background"), "request");
    expect(await peopleDue(app, { since: "2026-11-01T00:00:00.000Z", limit: 3 })).toEqual([]);
    expect(await settleCodeWorks(app)).toEqual({ pushed: [], superseded: [] });
    expect(await syncChatMembers(app)).toBe(0);
    const stages = asked.mock.calls.map(([job]) => "stage" in job ? job.stage : job.op);
    expect(stages).toEqual(expect.arrayContaining(["work-people-p2p", "work-people-near", "code-settle", "lark-member-chats"]));
    expect(ran("m.sender_id id, count(*) n") + ran("$.supersededBy') is null) open") + ran("with chats as")).toBe(0);
  });
});
