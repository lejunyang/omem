import { afterAll, describe, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { boot } from "../src/main.ts";
import { stopWorker } from "../src/agents/runs.ts";
import { all, one, run } from "../src/core/db.ts";
import { createSpace } from "../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../src/core/users.ts";
import { remember } from "../src/memory/store.ts";
import { writePage } from "../src/wiki/store.ts";
import { pendingAsks } from "../src/search/asks-backfill.ts";

describe("question backfill settings status", async () => {
  const fixture = testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });

  it("returns the disabled default without creating a row, and creates it on save", async () => {
    run(app.db, "delete from schedules where id='asks-backfill'");
    const read = await server.inject({ method: "GET", url: "/api/schedules" });
    expect(read.statusCode).toBe(200);
    expect(read.json().schedules.find((s: { id: string }) => s.id === "asks-backfill")).toMatchObject({ enabled: false, cron: "20 4 * * *", config: { batchesPerDay: 5 }, lastRunAt: null });
    expect(read.json().next["asks-backfill"]).toBeNull();
    expect(one(app.db, "select id from schedules where id='asks-backfill'")).toBeUndefined();
    const saved = await server.inject({ method: "PUT", url: "/api/schedules/asks-backfill", payload: { config: { batchesPerDay: 7 } } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ enabled: false, config: { batchesPerDay: 7 } });
    expect(one(app.db, "select config from schedules where id='asks-backfill'")).toEqual({ config: '{"batchesPerDay":7}' });
    expect((await server.inject({ method: "GET", url: "/api/schedules" })).json().schedules.find((s: { id: string }) => s.id === "asks-backfill").config).toEqual({ batchesPerDay: 7 });
    expect((await server.inject({ method: "PUT", url: "/api/schedules/unknown", payload: { enabled: false } })).statusCode).toBe(404);
  });

  it("counts pages and currently valid memories only within readable spaces using partial indexes", async () => {
    createSpace(app, { id: "team", name: "项目 A" });
    createSpace(app, { id: "hidden", name: "项目 B" });
    createUser(app, { id: "settings-reader", name: "设置查看者" });
    // Give access to the status API, while content visibility remains limited to team.
    const { saveRole } = await import("../src/auth/permissions.ts");
    const role = saveRole(app, { id: "status-reader", name: "设置查看", scope: "global", permissions: ["settings.assistant.view"] });
    const { setUserRole } = await import("../src/core/users.ts");
    setUserRole(app, "settings-reader", role.id);
    addMember(app, "team", "settings-reader", "reader");
    const baseline = pendingAsks(app, null);
    for (const space of ["team", "hidden"]) {
      writePage(app, space, "empty", { meta: { title: "协议校验" }, body: "正文" }, { commit: false });
      writePage(app, space, "has-asks", { meta: { title: "协议校验", asks: ["如何检查声明版本"] }, body: "正文" }, { commit: false });
      remember(app, { spaceId: space, kind: "experience", content: "核对协议" });
      remember(app, { spaceId: space, kind: "preference", content: "优先检查声明" });
      remember(app, { spaceId: space, kind: "fact", content: "声明有版本", asks: ["如何检查声明版本"] });
      for (const [field, value] of [["status", "retracted"], ["status", "superseded"], ["valid_from", "2999-01-01"], ["valid_to", "2000-01-01"]]) {
        const m = remember(app, { spaceId: space, kind: "fact", content: "历史协议" });
        run(app.db, `update memories set ${field}=? where id=?`, value, m.id);
      }
    }
    const owner = (await server.inject({ method: "GET", url: "/api/schedules" })).json();
    expect(owner.pending).toEqual({ pages: baseline.pages + 2, memories: baseline.memories + 4 });
    const headers = { authorization: `Bearer ${createApiToken(app, "settings-reader", "test")}` };
    const reader = await server.inject({ method: "GET", url: "/api/schedules", headers });
    expect(reader.statusCode).toBe(200);
    expect(reader.json().pending).toEqual({ pages: 1, memories: 2 });
    expect(pendingAsks(app, [])).toEqual({ pages: 0, memories: 0 });
    for (const [table, suffix, index] of [["pages", "", "pages_without_asks"], ["memories", " and status='active'", "memories_without_asks"]]) {
      const plan = all<{ detail: string }>(app.db, `explain query plan select count(*) from ${table} where asks='[]'${suffix} and space_id in (select value from json_each(?))`, '["team"]');
      expect(plan.some(p => p.detail.includes(index))).toBe(true);
      const unscoped = all<{ detail: string }>(app.db, `explain query plan select count(*) from ${table} where asks='[]'${suffix}`);
      expect(unscoped.some(p => p.detail.includes(index))).toBe(true);
    }
  });
});
