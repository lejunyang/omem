import { afterAll, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { boot } from "../../../src/main.ts";
import { stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { git } from "../../../src/core/git.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { getMemory, memoryHistory, remember, supersede } from "../../../src/context/memory/store.ts";
import { textIndex } from "../../../src/context/search/text-index.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { pageContext, readPage, writePage } from "../../../src/context/wiki/store.ts";

describe("question fields through the existing editor API", async () => {
  const fixture = await testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });
  const ask = "按钮点了没有反应";
  it("roundtrips page metadata and explicitly clears it without losing the body", async () => {
    const url = "/api/wiki/personal/page/guides/protocol";
    const payload = { title: "协议校验", body: "检查协议声明", asks: [ask] };
    const write = await server.inject({ method: "PUT", url, payload });
    expect(write.statusCode).toBe(200);
    expect(write.json().meta.asks).toEqual([ask]);
    expect((await server.inject({ method: "GET", url })).json().meta.asks).toEqual([ask]);
    const base = write.json().revision;
    expect(base).toMatch(/^p[0-9a-f]{32}$/);
    expect((await server.inject({ method: "PUT", url, payload })).statusCode).toBe(409);
    const clear = await server.inject({ method: "PUT", url, payload: { ...payload, base, asks: [], replaceAsks: true } });
    expect(clear.statusCode).toBe(200);
    const conflict = await server.inject({ method: "PUT", url, payload: { ...payload, body: "旧稿", base } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).not.toContain(payload.body);
    expect((await server.inject({ method: "GET", url })).json().revision).toBe(clear.json().revision);
    expect(clear.json()).toMatchObject({ meta: { asks: [] }, body: write.json().body });
  });
  it("writes, replaces and inherits memory questions through the editor routes", async () => {
    const saved = await server.inject({ method: "POST", url: "/api/memories", payload: { kind: "experience", content: "检查协议声明", asks: [ask] } });
    expect(saved.statusCode).toBe(200);
    const m = saved.json();
    expect(m.asks).toEqual([ask]);
    const next = await server.inject({ method: "POST", url: `/api/memories/${m.id}/supersede`, payload: { content: "核对协议版本" } });
    expect(next.json().asks).toEqual([ask]);
    const clear = await server.inject({ method: "PATCH", url: `/api/memories/${next.json().id}`, payload: { asks: [] } });
    expect(clear.json()).toMatchObject({ id: next.json().id, content: "核对协议版本", asks: [] });
  });
});

describe("dedicated question replacement APIs", async () => {
  const fixture = await testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });
  const ask = "按钮点了没有反应";
  const nextAsk = "页面打开以后一直空白";
  const questions = (item: string) => all(app.db, "select text from search_rows where item=? and part='ask' order by id", item);
  const worded = async (item: string) => (await (await textIndex(app)).query("row", { terms: ["空白"], limit: 10 })).filter(r => r.data.item === item);

  it("replaces and clears page questions without writing or certifying the page again", async () => {
    const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "guide", title: "协议", text: "旧协议" });
    const p = await writePage(app, "personal", "guides/questions", { meta: { title: "协议校验", asks: [ask], updated: "2026-01-01" }, body: `检查协议 [依据](src:${source.id}#L1-L1)` });
    await upsertSource(app, { spaceId: "personal", kind: "note", uri: "guide", title: "协议", text: "新协议" });
    const before = await readPage(app, "personal", p.slug);
    const row = await one(app.db, "select updated_at from pages where id=?", p.id);
    const cites = await all(app.db, "select * from page_cites where page_id=?", p.id);
    const writes = await all(app.db, "select * from page_writes where space_id='personal' and slug=?", p.slug);
    const runs = await all(app.db, "select id from runs");
    const commits = Number(git(app.libraryDir, ["rev-list", "--count", "HEAD"]).stdout);
    const url = "/api/wiki/personal/asks/guides/questions";
    const saved = await server.inject({ method: "PUT", url, payload: { asks: [nextAsk] } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ asks: [nextAsk] });
    const stale = await server.inject({ method: "PUT", url, payload: { base: before.revision, asks: [] } });
    expect(stale.statusCode).toBe(409);
    expect(await readPage(app, "personal", p.slug)).toMatchObject({ meta: { ...before.meta, asks: [nextAsk] }, body: before.body });
    expect(await one(app.db, "select updated_at from pages where id=?", p.id)).toEqual(row);
    expect(await all(app.db, "select * from page_cites where page_id=?", p.id)).toEqual(cites);
    expect((await pageContext(app, "personal", p.slug)).sources[0].stale).toBe(true);
    expect(await all(app.db, "select * from page_writes where space_id='personal' and slug=?", p.slug)).toEqual(writes);
    expect(await all(app.db, "select id from runs")).toEqual(runs);
    expect(Number(git(app.libraryDir, ["rev-list", "--count", "HEAD"]).stdout)).toBe(commits + 1);
    expect(git(app.libraryDir, ["log", "-1", "--format=%s"]).stdout).toContain("改问法");
    expect(await questions(p.id)).toEqual([{ text: nextAsk }]);
    expect(await worded(p.id)).toHaveLength(1);
    expect((await server.inject({ method: "PUT", url, payload: { asks: [] } })).json()).toEqual({ asks: [] });
    expect((await readPage(app, "personal", p.slug)).meta.asks).toEqual([]);
    expect(await questions(p.id)).toEqual([]);
    expect(await worded(p.id)).toEqual([]);
    const audit = await all<{ actor: string; detail: string }>(app.db, "select actor,detail from audit_events where action='wiki.asks' and target=? order by id", p.id);
    expect(audit.map(a => [a.actor, JSON.parse(a.detail)])).toEqual([["owner", { before: 1, after: 1 }], ["owner", { before: 1, after: 0 }]]);
  });

  it("replaces and clears memory questions preserving author, review, vector and version chain", async () => {
    const original = await remember(app, { spaceId: "personal", kind: "experience", subject: "协议校验", content: "核对协议版本" });
    const m = await supersede(app, original.id, { content: "核对版本再检查声明", asks: [ask] });
    await run(app.db, "update memories set reviewed_at='2026-12-01',review_verdict='rewrite',reviewed_by='reviewer',review_note='原结论' where id=?", m.id);
    await run(app.db, "update search_rows set embedding=? where item=? and part='body'", new Uint8Array([1, 2, 3]), m.id);
    const body = async () => (await all<{ id: number; text: string; version: string; embedding: Uint8Array }>(app.db, "select id,text,version,embedding from search_rows where item=? and part='body'", m.id))
      .map(({ embedding, ...row }) => ({ ...row, vector: [...embedding] }));
    const [{ version: _, ...indexed }] = await body();
    const before = (await one<Record<string, unknown>>(app.db, "select * from memories where id=?", m.id))!;
    const history = await memoryHistory(app, m.id);
    const count = await one(app.db, "select count(*) n from memories");
    const url = `/api/memories/${m.id}/asks`;
    expect((await server.inject({ method: "PUT", url, payload: { asks: [nextAsk] } })).json()).toEqual({ asks: [nextAsk] });
    expect((await getMemory(app, m.id)).asks).toEqual([nextAsk]);
    const after = (await one<Record<string, unknown>>(app.db, "select * from memories where id=?", m.id))!;
    expect({ ...after, asks: before.asks, updated_at: before.updated_at }).toEqual(before);
    expect((await memoryHistory(app, m.id)).map(x => x.id)).toEqual(history.map(x => x.id));
    expect(await one(app.db, "select count(*) n from memories")).toEqual(count);
    expect(await body()).toMatchObject([{ ...indexed, vector: [1, 2, 3] }]);
    expect(await questions(m.id)).toEqual([{ text: nextAsk }]);
    expect(await worded(m.id)).toHaveLength(1);
    expect((await server.inject({ method: "PUT", url, payload: { asks: [] } })).json()).toEqual({ asks: [] });
    expect(await questions(m.id)).toEqual([]);
    expect(await worded(m.id)).toEqual([]);
    const audit = await all<{ actor: string; detail: string }>(app.db, "select actor,detail from audit_events where action='memory.asks' and target=? order by id", m.id);
    expect(audit.map(a => [a.actor, JSON.parse(a.detail)])).toEqual([["owner", { before: 1, after: 1 }], ["owner", { before: 1, after: 0 }]]);
  });

  it("validates request shape and applies existing trimming, Unicode length, title and duplicate limits", async () => {
    const p = await writePage(app, "personal", "validation", { meta: { title: "协议校验" }, body: "正文" });
    const m = await remember(app, { spaceId: "personal", kind: "fact", subject: "协议校验", content: "核对协议" });
    for (const [url, limit] of [[`/api/wiki/personal/asks/${p.slug}`, 8], [`/api/memories/${m.id}/asks`, 5]] as const) {
      for (const payload of [{}, { asks: "文字" }, { asks: [123] }]) expect((await server.inject({ method: "PUT", url, payload })).statusCode).toBe(400);
      const questions = ["  ABCD？  ", "abcd", "协议校验？", "短", "😀".repeat(81), "😀".repeat(4), ...Array.from({ length: 10 }, (_, i) => `如何校验协议${i}`)];
      const result = await server.inject({ method: "PUT", url, payload: { asks: questions } });
      expect(result.statusCode).toBe(200);
      expect(result.json().asks).toEqual(["ABCD？", "😀".repeat(4), ...questions.slice(6)].slice(0, limit));
    }
  });

  it("allows writers, rejects readers with 403 and hides invisible or absent targets with 404", async () => {
    await createSpace(app, { id: "team", name: "项目 A" });
    await writePage(app, "team", "guides/private", { meta: { title: "协议校验" }, body: "正文" });
    const m = await remember(app, { spaceId: "team", kind: "fact", content: "核对协议" });
    for (const [id, role] of [["reader", "reader"], ["writer", "editor"], ["outsider", null]] as const) {
      await createUser(app, { id, name: id });
      if (role) await addMember(app, "team", id, role);
      const headers = { authorization: `Bearer ${await createApiToken(app, id, "test")}` };
      for (const url of ["/api/wiki/team/asks/guides/private", `/api/memories/${m.id}/asks`]) {
        const response = await server.inject({ method: "PUT", url, headers, payload: { asks: [ask] } });
        expect(response.statusCode).toBe(role === "editor" ? 200 : role === "reader" ? 403 : 404);
      }
      for (const url of ["/api/wiki/team/asks/missing", "/api/memories/missing/asks"]) {
        const response = await server.inject({ method: "PUT", url, headers, payload: { asks: [ask] } });
        expect(response.statusCode).toBe(url.includes("wiki") && role === "reader" ? 403 : 404);
      }
    }
  });
});
