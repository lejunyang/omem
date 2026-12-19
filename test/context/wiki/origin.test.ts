import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { createRun, type RunKind } from "../../../src/kernel/agent/run/runs.ts";
import { remember, supersede } from "../../../src/context/memory/store.ts";
import { createCorrection } from "../../../src/context/wiki/corrections.ts";
import { nominate, settleNominations } from "../../../src/context/wiki/distill.ts";
import { memoryOrigin } from "../../../src/context/wiki/origin.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { insightRecords } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

let app: ReturnType<typeof testApp>;
const spaceId = "personal", userId = "owner";
beforeEach(() => {
  app = testApp();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
});
afterEach(() => {
  vi.useRealTimers();
  app.db.close();
});

function writer(kind: RunKind, input: Record<string, unknown> = {}) {
  return createRun(app, { spaceId, userId, kind, title: "项目 A", input }).id;
}
function save(slug: string, runId?: string, actor = "agent") {
  writePage(app, spaceId, slug, { meta: { title: slug }, body: "项目 A 的验收范围" }, { actor, runId, commit: false });
  return one<{ origin: string | null }>(app.db, "select origin from page_writes where space_id=? and slug=? order by id desc limit 1", spaceId, slug)!.origin;
}

it("每次写入按当次运行记来由，人工、无从判断和其他页面种类留空", () => {
  const ask = writer("ask");
  expect(save("scope", ask)).toBe("asked");
  expect(one(app.db, `select p.id from pages p join page_writes w on w.slug=p.slug and w.space_id=p.space_id
    where w.at=p.created_at and w.slug='scope'`)).toEqual({ id: "personal/scope" });
  expect(save("scope", writer("wiki-write", { questionIds: ["q"] }))).toBe("asked");
  for (const kind of ["ingest", "digest", "dream", "heartbeat", "wiki-lint"] as const)
    expect(save("scope", writer(kind))).toBe("guess");
  expect(save("scope", ask, "user")).toBeNull();
  expect(save("scope", writer("ask", { wake: true }))).toBeNull();
  expect(save("scope", writer("wiki-write"))).toBeNull();
  expect(save("scope", writer("sync"))).toBeNull();
  expect(save("scope")).toBeNull();
  expect(save("topic/index", ask)).toBeNull();
  expect(save("cases/example", ask)).toBeNull();
});

it("手动补写的规划和子运行都算推测会用到，本人指正引出的重写算有人问过", () => {
  const generation = writer("wiki-plan");
  run(app.db, "insert into wiki_coverage_tries(space_id,source_id,at,generation_id) values(?,?,?,?)", spaceId, "doc", new Date().toISOString(), generation);
  expect(save("scope", generation)).toBe("guess");
  expect(save("scope", writer("wiki-write", { generation }))).toBe("guess");
  expect(save("guide", writer("wiki-write", { auto: true }))).toBe("guess");
  app.config.wiki.corrections.sweep = 0;
  const correction = createCorrection(app, spaceId, { slug: "scope", wrong: "周一", right: "周二" }, { userId });
  expect(save("scope", correction.writeRuns[0])).toBe("asked");
});

it("只看写进这页的提名，回扫、没搜到的线索和更正优先于材料收录", () => {
  const common = { userId, space: spaceId, kind: "knowledge", conclusion: "项目 A 周二验收" } as const;
  const ingest = nominate(app, { ...common, origin: "run", runId: writer("ingest") }).id;
  const corrected = nominate(app, { ...common, origin: "ingest", wrong: "验收日期有误" }).id;
  const scout = writer("miss-scout");
  run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,created_at,run_id) values('lead','miss','query',?,?,?)", spaceId, new Date().toISOString(), scout);
  const miss = nominate(app, { ...common, origin: "scout", runId: scout, leads: ["lead"] }).id;
  const publish = (slug: string, distill: string[]) => {
    const id = writer("wiki-write", { brief: { slug }, distill });
    for (const nomination of distill) run(app.db, "update distill_nominations set write_run=? where id=?", id, nomination);
    return id;
  };
  expect(save("ingest", publish("ingest", [ingest]))).toBe("guess");
  const mixed = publish("mixed", [nominate(app, { ...common, origin: "ingest" }).id, corrected]);
  expect(save("mixed", mixed)).toBe("asked");
  expect(save("split", mixed)).toBeNull();
  expect(save("miss", publish("miss", [miss]))).toBe("asked");
  for (const origin of ["sweep", "backfill"] as const) {
    const id = nominate(app, { ...common, origin }).id;
    expect(save(origin, publish(origin, [id]))).toBe("asked");
  }
});

it("记忆按当前版本的运行和本条的沉淀结果算来由，本人改写的留空", () => {
  const fact = { spaceId, kind: "fact", content: "项目 A 的验收日期" } as const;
  const old = remember(app, { ...fact, runId: writer("ingest") });
  const updated = supersede(app, old.id, { content: "项目 A 周二验收", runId: writer("ask") });
  const direct = remember(app, { ...fact, createdBy: "user", runId: writer("ask") });
  expect(memoryOrigin(app, old.id)).toBe("guess");
  expect(memoryOrigin(app, updated.id)).toBe("asked");
  expect(memoryOrigin(app, direct.id)).toBeNull();
  const exp = { userId, space: spaceId, kind: "experience", conclusion: "验收前核对日期" } as const;
  const ids = (["sweep", "ingest"] as const).map(origin => nominate(app, { ...exp, origin }).id);
  const batch = writer("distill", { group: "experience", ids });
  run(app.db, "update distill_nominations set batch_run=?", batch);
  const memories = ids.map(() => remember(app, { ...fact, kind: "experience", runId: batch }));
  settleNominations(app, batch, ids.map((id, i) => ({ id, decision: "written", note: "已写", result: [`mem:${memories[i].id}`] })));
  const labels = (filters: Record<string, string>) => Object.fromEntries(
    insightRecords(app, userId, filters, "distill:uses").records.map(r => [r.id, r.label]));
  expect(labels({})).toEqual({ [ids[0]]: expect.stringContaining("有人问过"), [ids[1]]: expect.stringContaining("推测会用到") });
  expect(labels({ space: spaceId })[ids[0]]).not.toContain("有人问过");
});
