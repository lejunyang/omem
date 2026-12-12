import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { run } from "../../../src/core/db.ts";
import { learningDigest } from "../../../src/loops/insights/learning-digest.ts";

const apps: ReturnType<typeof testApp>[] = [];
function setup() { const app = testApp(); apps.push(app); app.config.timezone = "Asia/Shanghai"; return app; }
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const until = "2026-12-04T20:25:00.000Z";
function search(app: ReturnType<typeof setup>, id: string, at: string, opened = "[]", results = "[]") {
  run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results,opened) values(?,?,'r','owner','answer','问题','hash',1,?,?)", id, at, results, opened);
}
function page(app: ReturnType<typeof setup>, id: string) {
  run(app.db, "insert into pages(id,space_id,slug,title,body,hash,updated_at,created_at) values(?,'personal',?,?,'','hash','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')", `personal/${id}`, id, `页面 ${id}`);
}

describe("search log learning digest", () => {
  it("uses calendar yesterday and includes the old never-found page count", () => {
    const app = setup(); page(app, "found"); page(app, "unseen");
    const result = JSON.stringify([{ kind: "page", ref: "page:personal/found", space: "personal", rank: 1, score: 1, via: ["全文"] }]);
    search(app, "before", "2026-12-03T15:59:59.000Z");
    search(app, "empty", "2026-12-03T16:00:00.000Z");
    search(app, "opened", "2026-12-04T15:59:59.000Z", '["page:personal/found"]', result);
    search(app, "today", "2026-12-04T16:00:00.000Z");
    const d = learningDigest(app, "2026-12-01T00:00:00.000Z", until)!;
    expect(d.body).toContain("昨天（2026-12-04）");
    expect(d.body).toContain("50.0%（1/2 次）");
    expect(d.body).toContain("从没被搜到过的页面 1 页");
    expect(d.counts).toMatchObject({ searches: 2, unopenedSearchRate: 0.5, neverFoundPages: 1 });
  });
  it("omits both retrieval lines when there are no observations", () => {
    const app = setup(); page(app, "old");
    const d = learningDigest(app, "2026-12-01T00:00:00.000Z", until);
    expect(d?.body ?? "").not.toContain("知识检索");
    expect(d?.counts ?? {}).not.toHaveProperty("neverFoundPages");
    expect(d?.counts ?? {}).not.toHaveProperty("unopenedSearchRate");
  });
  it("omits the yesterday ratio on a day without searches but keeps an observed stock count", () => {
    const app = setup(); page(app, "old");
    search(app, "previous", "2026-12-02T00:00:00.000Z", "[]", JSON.stringify([{ ref: "mem:m", space: "personal" }]));
    const d = learningDigest(app, "2026-12-01T00:00:00.000Z", until)!;
    expect(d.body).toContain("从没被搜到过的页面 1 页");
    expect(d.body).not.toContain("昨天（");
  });
});
