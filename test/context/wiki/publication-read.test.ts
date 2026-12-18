import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { App } from "../../../src/core/app.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { run } from "../../../src/core/db.ts";
import { FrozenPack } from "../../../src/loops/improve/evals/frozen.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, OWNER } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { assignRun } from "../../../src/kernel/identity/run-subjects.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { pageFile, writePage } from "../../../src/context/wiki/pages/storage.ts";
import { verifiedWikiPublication } from "../../../src/context/wiki/publication-commit.ts";
import { setVerifiedWikiReadSpacesForTests, wikiCurrentBodyForReader } from "../../../src/context/wiki/publication-read.ts";
import { sqliteTestApp } from "../../helpers.ts";

const team = "guarded-team", legacy = "ordinary-unaffected-team", a = "test-reader-a", b = "test-reader-b";
const key = "plumfruit authentic current synthetic note";
const note = { spaceId: team, kind: "note" as const, uri: "note:publication-read-fixture", title: "虚构来源", text: key };
const fixtures: { app: ReturnType<typeof sqliteTestApp>; server: Awaited<ReturnType<typeof startServer>> }[] = [];
afterEach(async () => { for (const f of fixtures.splice(0)) { await f.server.close(); f.app.db.close(); rmSync(f.app.home, { recursive: true, force: true }); } });

async function fixture() {
  const app = sqliteTestApp();
  for (const space of [team, legacy]) createSpace(app, { id: space, name: "虚构团队", kind: "project" });
  const headers = new Map<string, { authorization: string }>();
  for (const id of [a, b]) {
    createUser(app, { id, name: "虚构成员" });
    for (const space of [team, legacy]) addMember(app, space, id, "reader");
    headers.set(id, { authorization: `Bearer ${createApiToken(app, id, "fixture")}` });
  }
  const service = verifiedWikiPublication(app, { enabled: true });
  const sourceId = upsertSource(app, note).id, selection = { spaceId: team, sourceId };
  const draft = service.preview(OWNER, selection);
  if (draft.outcome !== "prepared") throw Error(draft.reason);
  expect(service.commit(OWNER, selection, draft.revision)).toEqual({ outcome: "published", pageId: `${team}/${draft.slug}` });
  for (const spaceId of [team, legacy]) writePage(app, spaceId, "old", { meta: { title: "虚构旧标题", summary: "fixture unknown summary" }, body: "fixture historical or cold-backup text" }, { actor: "user", commit: false });
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  fixtures.push({ app, server });
  const get = (viewer: string, path = `/api/wiki/${team}/page/${draft.slug}`) => server.inject({ url: path, headers: headers.get(viewer) });
  const tool = (viewer: string, spaceId = team, slug = draft.slug, view?: ToolContext["view"], runId: string | null = null) => callTool({
    app, userId: viewer, runId, actor: "agent", spaceId, spaces: [spaceId], tools: new Set(["read_page", "list_pages"]), view,
  }, "read_page", { page: slug });
  const url = `/api/wiki/${team}/page/${draft.slug}`;
  return { app, url, get, tool, slug: draft.slug, enable: () => setVerifiedWikiReadSpacesForTests(app, [team]) };
}

it("real page HTTP and agent tool recheck the same reader after source revocation; no metadata or cached-body shortcut", async () => {
  const f = await fixture();
  f.enable();
  for (const viewer of [a, b]) {
    const r = await f.get(viewer);
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json()).toMatchObject({ slug: f.slug, body: expect.stringContaining(key) });
    expect(r.json()).not.toHaveProperty("context");
    expect((await f.tool(viewer)).text).toContain(key);
  }
  run(f.app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?, 'sources.view', 'space', ?, 'deny', ?, ?)",
    b, team, "2026-12-19T00:00:00.000Z", OWNER);
  expect((await f.get(a)).json().body).toContain(key);
  const lost = await f.get(b), tool = await f.tool(b);
  expect(lost.statusCode).toBe(404);
  expect(lost.body).not.toContain(key);
  expect(tool.isError).toBe(true);
  expect(tool.text).not.toContain(key);
  const delegated = createRun(f.app, { kind: "ask", title: "虚构代办", userId: OWNER, spaceId: team });
  try {
    assignRun(f.app, delegated.id, b, true);
    const borrowed = await f.tool(OWNER, team, f.slug, undefined, delegated.id);
    expect(borrowed.isError).toBe(true);
    expect(borrowed.text).not.toContain(key);
  } finally { assignRun(f.app, delegated.id, null); }
});

it("real read surfaces reject old pages, history and replay in a guarded space, leaving the default and other spaces unchanged", async () => {
  const f = await fixture();
  expect((await f.get(a, `/api/wiki/${team}/page/old`)).json().body).toContain("fixture historical");
  f.enable();
  for (const path of [`${f.url}?version=previous`, `/api/wiki/${team}/page/old`, `/api/wiki/${team}`, `/api/graph?space=${team}`]) {
    const r = await f.get(a, path);
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toMatch(/plumfruit|historical|unknown summary/);
  }
  expect((await f.tool(a, team, "old")).isError).toBe(true);
  const historical = await f.tool(a, team, f.slug, { asOf: "2026-12-18T00:00:00.000Z" });
  expect(historical.isError).toBe(true);
  expect(historical.text).not.toContain(key);
  const frozen = new FrozenPack({ pages: [{ id: `${team}/${f.slug}`, spaceId: team, slug: f.slug,
    title: "虚构冷副本", summary: "", body: "synthetic frozen-only text", hash: "not-current", updatedAt: "2026-12-18T00:00:00.000Z", role: "read" }] });
  const replay = await f.tool(a, team, f.slug, { frozen });
  expect(replay.isError).toBe(true);
  expect(replay.text).not.toContain("frozen-only");
  expect(frozen.used.size).toBe(0);
  const outside = await f.get(a, `/api/wiki/${legacy}/page/old`);
  expect(outside.statusCode).toBe(200);
  expect(outside.json().body).toContain("fixture historical");
  expect((await f.tool(a, legacy, "old")).isError).toBe(false);
});

it("stale underlying source, wrong on-disk bytes or stale indexed copy do not render", async () => {
  const f = await fixture();
  f.enable();
  const file = pageFile(f.app, team, f.slug), saved = readFileSync(file);
  appendFileSync(file, "fixture unreviewed append\n");
  const altered = await f.get(a);
  expect(altered.statusCode).toBe(404);
  expect(altered.body).not.toContain("unreviewed");
  expect((await f.tool(a)).isError).toBe(true);
  writeFileSync(file, saved);
  expect((await f.get(a)).statusCode).toBe(200);
  run(f.app.db, "update pages set summary=? where id=?", "fixture stale cached summary", `${team}/${f.slug}`);
  expect((await f.get(a)).statusCode).toBe(404);
  run(f.app.db, "update pages set summary='' where id=?", `${team}/${f.slug}`);
  run(f.app.db, "update sources set visibility='fixture-unknown' where uri=?", note.uri);
  expect((await f.get(a)).statusCode).toBe(404);
  run(f.app.db, "update sources set visibility='space' where uri=?", note.uri);
  expect((await f.get(a)).statusCode).toBe(200);
  upsertSource(f.app, { ...note, text: "fixture changed original" });
  const stale = await f.get(a);
  expect(stale.statusCode).toBe(404);
  expect(stale.body).not.toContain(key);
});

it("durable Wiki/index bytes cannot re-create a current receipt on a reopened App or authorize an unaudited audience member", async () => {
  const f = await fixture();
  f.enable();
  const newReader = createUser(f.app, { id: "fixture-later-reader", name: "虚构新增成员" }).id;
  addMember(f.app, team, newReader, "reader");
  expect((await f.tool(newReader)).isError).toBe(true);
  expect((await f.get(a)).statusCode).toBe(200);
  // Identical on-disk content is deliberately not treated as a still-live receipt after reopening.
  const reopened = App.open(f.app.home);
  try {
    setVerifiedWikiReadSpacesForTests(reopened, [team]);
    expect(() => wikiCurrentBodyForReader(reopened, a, team, f.slug)).toThrow(/没有可核实/);
  } finally { reopened.db.close(); }
});
