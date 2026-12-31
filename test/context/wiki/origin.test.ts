import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { createRun, type RunKind } from "../../../src/kernel/agent/run/runs.ts";
import { remember, supersede } from "../../../src/context/memory/store.ts";
import { createCorrection } from "../../../src/context/wiki/corrections.ts";
import { nominate, settleNominations } from "../../../src/context/wiki/distill.ts";
import { memoryOrigin } from "../../../src/context/wiki/origin.ts";
import { pageBase, writePage } from "../../../src/context/wiki/store.ts";
import { insightRecords } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const spaceId = "personal", userId = "owner";
beforeEach(async () => {
  app = await testApp();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
});
afterEach(() => {
  vi.useRealTimers();
  app.db.close();
});

async function writer(kind: RunKind, input: Record<string, unknown> = {}) {
  return (await createRun(app, { spaceId, userId, kind, title: "项目 A", input })).id;
}
async function save(slug: string, runId?: string, actor = "agent") {
  await writePage(app, spaceId, slug, { meta: { title: slug }, body: "项目 A 的验收范围" }, { base: pageBase(app, spaceId, slug), actor, runId, commit: false });
  return (await one<{ origin: string | null }>(app.db, "select origin from page_writes where space_id=? and slug=? order by id desc limit 1", spaceId, slug))!.origin;
}

it("每次写入按当次运行记来由，人工、无从判断和其他页面种类留空", async () => {
  const ask = await writer("ask");
  expect(await save("scope", ask)).toBe("asked");
  expect(await one(app.db, `select p.id from pages p join page_writes w on w.slug=p.slug and w.space_id=p.space_id
    where w.at=p.created_at and w.slug='scope'`)).toEqual({ id: "personal/scope" });
  expect(await save("scope", await writer("wiki-write", { questionIds: ["q"] }))).toBe("asked");
  for (const kind of ["ingest", "digest", "dream", "heartbeat", "wiki-lint"] as const)
    expect(await save("scope", await writer(kind))).toBe("guess");
  expect(await save("scope", ask, "user")).toBeNull();
  expect(await save("scope", await writer("ask", { wake: true }))).toBeNull();
  expect(await save("scope", await writer("wiki-write"))).toBeNull();
  expect(await save("scope", await writer("sync"))).toBeNull();
  expect(await save("scope")).toBeNull();
  expect(await save("topic/index", ask)).toBeNull();
  expect(await save("cases/example", ask)).toBeNull();
});

it("手动补写的规划和子运行都算推测会用到，本人指正引出的重写算有人问过", async () => {
  const generation = await writer("wiki-plan");
  await run(app.db, "insert into wiki_coverage_tries(space_id,source_id,at,generation_id) values(?,?,?,?)", spaceId, "doc", new Date().toISOString(), generation);
  expect(await save("scope", generation)).toBe("guess");
  expect(await save("scope", await writer("wiki-write", { generation }))).toBe("guess");
  expect(await save("guide", await writer("wiki-write", { auto: true }))).toBe("guess");
  app.config.wiki.corrections.sweep = 0;
  const correction = await createCorrection(app, spaceId, { slug: "scope", wrong: "周一", right: "周二" }, { userId });
  expect(await save("scope", correction.writeRuns[0])).toBe("asked");
});

it("只看写进这页的提名，回扫、没搜到的线索和更正优先于材料收录", async () => {
  const common = { userId, space: spaceId, kind: "knowledge", conclusion: "项目 A 周二验收" } as const;
  const ingest = (await nominate(app, { ...common, origin: "run", runId: await writer("ingest") })).id;
  const corrected = (await nominate(app, { ...common, origin: "ingest", wrong: "验收日期有误" })).id;
  const scout = await writer("miss-scout");
  await run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,created_at,run_id) values('lead','miss','query',?,?,?)", spaceId, new Date().toISOString(), scout);
  const miss = (await nominate(app, { ...common, origin: "scout", runId: scout, leads: ["lead"] })).id;
  const publish = async (slug: string, distill: string[]) => {
    const id = await writer("wiki-write", { brief: { slug }, distill });
    for (const nomination of distill) await run(app.db, "update distill_nominations set write_run=? where id=?", id, nomination);
    return id;
  };
  expect(await save("ingest", await publish("ingest", [ingest]))).toBe("guess");
  const mixed = await publish("mixed", [(await nominate(app, { ...common, origin: "ingest" })).id, corrected]);
  expect(await save("mixed", mixed)).toBe("asked");
  expect(await save("split", mixed)).toBeNull();
  expect(await save("miss", await publish("miss", [miss]))).toBe("asked");
  for (const origin of ["sweep", "backfill"] as const) {
    const id = (await nominate(app, { ...common, origin })).id;
    expect(await save(origin, await publish(origin, [id]))).toBe("asked");
  }
});

it("记忆按当前版本的运行和本条的沉淀结果算来由，本人改写的留空", async () => {
  const fact = { spaceId, kind: "fact", content: "项目 A 的验收日期" } as const;
  const old = await remember(app, { ...fact, runId: await writer("ingest") });
  const updated = await supersede(app, old.id, { content: "项目 A 周二验收", runId: await writer("ask") });
  const direct = await remember(app, { ...fact, createdBy: "user", runId: await writer("ask") });
  expect(await memoryOrigin(app, old.id)).toBe("guess");
  expect(await memoryOrigin(app, updated.id)).toBe("asked");
  expect(await memoryOrigin(app, direct.id)).toBeNull();
  const exp = { userId, space: spaceId, kind: "experience", conclusion: "验收前核对日期" } as const;
  const ids = await seqMap(["sweep", "ingest"] as const, async origin => (await nominate(app, { ...exp, origin })).id);
  const batch = await writer("distill", { group: "experience", ids });
  await run(app.db, "update distill_nominations set batch_run=?", batch);
  const memories = await seqMap(ids, () => remember(app, { ...fact, kind: "experience", runId: batch }));
  await settleNominations(app, batch, ids.map((id, i) => ({ id, decision: "written", note: "已写", result: [`mem:${memories[i].id}`] })));
  const labels = async (filters: Record<string, string>) => Object.fromEntries(
    (await insightRecords(app, userId, filters, "distill:uses")).records.map(r => [r.id, r.label]));
  expect(await labels({})).toEqual({ [ids[0]]: expect.stringContaining("有人问过"), [ids[1]]: expect.stringContaining("推测会用到") });
  expect((await labels({ space: spaceId }))[ids[0]]).not.toContain("有人问过");
});
