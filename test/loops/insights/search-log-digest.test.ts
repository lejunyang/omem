import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import * as db from "../../../src/core/db.ts";
import { run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { learningDigest } from "../../../src/loops/insights/learning-digest.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() { const app = await testApp(); apps.push(app); app.config.timezone = "Asia/Shanghai"; return app; }
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const until = "2026-12-04T20:25:00.000Z";
async function search(app: Awaited<ReturnType<typeof setup>>, id: string, at: string, opened = "[]", results = "[]") {
  await run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results,opened) values(?,?,'r','owner','answer','问题','hash',1,?,?)", id, at, results, opened);
}
async function page(app: Awaited<ReturnType<typeof setup>>, id: string) {
  await run(app.db, "insert into pages(id,space_id,slug,title,body,hash,updated_at,created_at) values(?,'personal',?,?,'','hash','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')", `personal/${id}`, id, `页面 ${id}`);
}

describe("search log learning digest", () => {
  it("uses calendar yesterday and includes the old never-found page count", async () => {
    const app = await setup(); await page(app, "found"); await page(app, "unseen");
    const result = JSON.stringify([{ kind: "page", ref: "page:personal/found", space: "personal", rank: 1, score: 1, via: ["全文"] }]);
    await search(app, "before", "2026-12-03T15:59:59.000Z");
    await search(app, "empty", "2026-12-03T16:00:00.000Z");
    await search(app, "opened", "2026-12-04T15:59:59.000Z", '["page:personal/found"]', result);
    await search(app, "today", "2026-12-04T16:00:00.000Z");
    const d = (await learningDigest(app, "2026-12-01T00:00:00.000Z", until))!;
    expect(d.body).toContain("昨天（2026-12-04）");
    expect(d.body).toContain("50.0%（1/2 次）");
    expect(d.body).toContain("从没被搜到过的页面 1 页");
    expect(d.counts).toMatchObject({ searches: 2, unopenedSearchRate: 0.5, neverFoundPages: 1 });
  });
  it("omits both retrieval lines when there are no observations", async () => {
    const app = await setup(); await page(app, "old");
    const d = await learningDigest(app, "2026-12-01T00:00:00.000Z", until);
    expect(d?.body ?? "").not.toContain("知识检索");
    expect(d?.counts ?? {}).not.toHaveProperty("neverFoundPages");
    expect(d?.counts ?? {}).not.toHaveProperty("unopenedSearchRate");
  });
  it("omits the yesterday ratio on a day without searches but keeps an observed stock count", async () => {
    const app = await setup(); await page(app, "old");
    await search(app, "previous", "2026-12-02T00:00:00.000Z", "[]", JSON.stringify([{ ref: "mem:m", space: "personal" }]));
    const d = (await learningDigest(app, "2026-12-01T00:00:00.000Z", until))!;
    expect(d.body).toContain("从没被搜到过的页面 1 页");
    expect(d.body).not.toContain("昨天（");
  });
});

it("早报在核查线索汇总前排除曾读过成员个人空间的问答", async () => {
  const app = await setup();
  const member = await createUser(app, { name: "示例成员" });
  const hidden = personalSpaceId(member.id);
  const at = "2026-12-04T06:00:00.000Z";
  for (const [id, scope] of [["visible", ["personal"]], ["mixed", ["personal", hidden]]] as const) {
    await run(app.db, "insert into runs(id,user_id,kind,status,created_at,space_id,scope) values(?,'owner','ask','done',?,'personal',?)", id, at, JSON.stringify(scope));
    await run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,created_at,settled_at,outcome,miss) values(?,'miss',?,'personal',?,?,'nothing',?)",
      id, id, at, at, JSON.stringify({ asksAdded: id === "mixed" ? 1 : 0 }));
  }
  const digest = () => learningDigest(app, "2026-12-03T00:00:00.000Z", until);
  expect((await digest())?.counts).toMatchObject({ missChecked: 2, missAsksAdded: 1, knowledgeGaps: 2 });
  app.config.members.ownerSeesPersonal = false;
  const lookups = vi.spyOn(db, "all");
  try {
    expect((await digest())?.counts).toMatchObject({ missChecked: 1, missAsksAdded: 0, knowledgeGaps: 1 });
    const reads = lookups.mock.calls.filter(([, sql]) => sql.includes("from runs where id in"));
    expect(reads).toHaveLength(1);
    expect(reads[0][1]).toMatch(/^select id from runs/);
  } finally { lookups.mockRestore(); }
});
