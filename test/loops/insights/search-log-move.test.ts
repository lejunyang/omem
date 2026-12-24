import { afterEach, describe, expect, it } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { searchFunnel } from "../../../src/loops/insights/search-funnel.ts";
import { pruneSearchLog } from "../../../src/context/search/search-log.ts";
import { movePages, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const day = 86400_000;
const at = Date.now();
const old = new Date(at - 60 * day).toISOString();
const firstAt = new Date(at - 40 * day).toISOString();
const range = { from: new Date(at - 5 * day).toISOString(), to: new Date(at + day).toISOString(), spaces: null };
const apps: ReturnType<typeof testApp>[] = [];
function setup() { const app = testApp(); apps.push(app); return app; }
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

function page(app: ReturnType<typeof testApp>, slug: string, createdAt = old) {
  writePage(app, "personal", slug, { meta: { title: `页面 ${slug}` }, body: "示例页面正文" }, { commit: false });
  run(app.db, "update pages set created_at = ?, updated_at = ? where id = ?", createdAt, createdAt, `personal/${slug}`);
}

function hit(app: ReturnType<typeof testApp>, slug: string) {
  const results = [{ kind: "page", ref: `page:personal/${slug}`, space: "personal", rank: 1, score: 1, via: ["全文"] }];
  run(app.db, `insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results)
    values(?,?,'turn','owner','answer','示例查询','hash',?)`, slug, firstAt, JSON.stringify(results));
}

describe("search funnel after moving pages", () => {
  it("keeps an old unseen page in the never-found funnel immediately after a move", () => {
    const app = setup(); page(app, "unseen");
    expect(searchFunnel(app, range).byKind.page.neverFound).toBe(1);

    movePages(app, "personal", [{ from: "unseen", to: "guides/unseen" }]);

    const stored = one<{ created_at: string; updated_at: string }>(app.db, "select created_at, updated_at from pages where id = 'personal/guides/unseen'")!;
    expect(stored.created_at).toBe(old);
    expect(stored.updated_at).not.toBe(old);
    const funnel = searchFunnel(app, range);
    expect(funnel.byKind.page).toEqual({ total: 1, found: 0, opened: 0, cited: 0, neverFound: 1 });
    expect(funnel.neverFound).toEqual([{ kind: "page", ref: "page:personal/guides/unseen", title: "页面 unseen", writtenAt: old }]);
    expect(all(app.db, "select * from search_seen")).toEqual([]);
  });

  it("keeps the first hit across repeated and folder moves after the detail log expires", () => {
    const app = setup(); page(app, "seen"); hit(app, "seen");
    expect(pruneSearchLog(app, at + 60 * 86400_000)).toBe(1);
    expect(searchFunnel(app, range).byKind.page.neverFound).toBe(0);

    movePages(app, "personal", [{ from: "seen", to: "guides/seen" }]);
    movePages(app, "personal", [{ from: "guides/", to: "reference/" }]);

    expect(one(app.db, "select created_at from pages where id = 'personal/reference/seen'")).toEqual({ created_at: old });
    expect(one(app.db, "select space_id, first_at from search_seen where ref = 'page:personal/reference/seen'")).toEqual({ space_id: "personal", first_at: firstAt });
    const funnel = searchFunnel(app, range);
    expect(funnel.byKind.page).toEqual({ total: 1, found: 0, opened: 0, cited: 0, neverFound: 0 });
    expect(funnel.neverFound).toEqual([]);
    expect(funnel.observation.firstAt).toBe(firstAt);
  });

  it("keeps age and first-hit state with each page when paths are swapped", () => {
    const app = setup();
    const seenCreatedAt = new Date(at - 50 * day).toISOString();
    page(app, "unseen"); page(app, "seen", seenCreatedAt); hit(app, "seen");

    movePages(app, "personal", [{ from: "unseen", to: "seen" }, { from: "seen", to: "unseen" }]);

    expect(one(app.db, "select created_at from pages where id = 'personal/seen'")).toEqual({ created_at: old });
    expect(one(app.db, "select created_at from pages where id = 'personal/unseen'")).toEqual({ created_at: seenCreatedAt });
    expect(one(app.db, "select first_at from search_seen where ref = 'page:personal/unseen'")).toEqual({ first_at: firstAt });
    expect(one(app.db, "select first_at from search_seen where ref = 'page:personal/seen'")).toBeUndefined();
    const funnel = searchFunnel(app, range);
    expect(funnel.byKind.page).toMatchObject({ total: 2, neverFound: 1 });
    expect(funnel.neverFound).toEqual([{ kind: "page", ref: "page:personal/seen", title: "页面 unseen", writtenAt: old }]);
  });
});
