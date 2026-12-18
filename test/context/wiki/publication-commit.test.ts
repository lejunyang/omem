import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, expect, it } from "vitest";
import { all, exec, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { setVisibility, sourceVisible } from "../../../src/kernel/identity/visibility.ts";
import { getSource, upsertSource } from "../../../src/context/sources/store.ts";
import { textIndex } from "../../../src/context/search/text-index.ts";
import { pageExists, pageFile, readPage } from "../../../src/context/wiki/pages/storage.ts";
import { verifiedWikiPublication } from "../../../src/context/wiki/publication-commit.ts";
import { sqliteTestApp } from "../../helpers.ts";

const team = "publication-pilot-team", a = "fixture-a", b = "fixture-b";
const apps: ReturnType<typeof sqliteTestApp>[] = [];
const localNote = { spaceId: team, kind: "note" as const, uri: "note:open", title: "合成材料", text: "fixture original plumfruit" };
function stage() {
  const app = sqliteTestApp();
  apps.push(app);
  createSpace(app, { id: team, name: "合成团队", kind: "project" });
  for (const id of [a, b]) {
    createUser(app, { id, name: "虚构成员" });
    addMember(app, team, id, "reader");
  }
  const source = upsertSource(app, localNote);
  const selection = { spaceId: team, sourceId: source.id };
  return { app, selection, service: verifiedWikiPublication(app, { enabled: true }) };
}
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

it("is off without the test host, then exact local content publishes a new real Wiki file and index once", () => {
  const { app, selection, service } = stage();
  expect(verifiedWikiPublication(app).preview(OWNER, selection)).toEqual({ outcome: "blocked", reason: "disabled" });
  expect(verifiedWikiPublication(app).commit(OWNER, selection, "0".repeat(64))).toEqual({ outcome: "blocked", reason: "disabled" });
  const p = service.preview(OWNER, selection);
  expect(p.outcome).toBe("prepared");
  if (p.outcome !== "prepared") throw Error(p.reason);
  expect(p).toEqual({ outcome: "prepared", slug: `verified-${selection.sourceId}`, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(pageExists(app, team, p.slug)).toBe(false);
  expect(all(app.db, "select id from pages")).toEqual([]);
  expect(service.commit(OWNER, selection, "0".repeat(64))).toEqual({ outcome: "blocked", reason: "revision-changed" });
  expect(service.commit(OWNER, selection, p.revision)).toEqual({ outcome: "published", pageId: `${team}/${p.slug}` });
  expect(readPage(app, team, p.slug).body).toContain(localNote.text);
  expect(one(app.db, "select source_id,hash from page_cites")).toEqual({ source_id: selection.sourceId, hash: getSource(app, selection.sourceId).hash });
  expect(textIndex(app).query("page", { terms: ["plumfruit"], spaces: [team], limit: 5 })).toHaveLength(1);
  expect(service.commit(OWNER, selection, p.revision)).toEqual({ outcome: "blocked", reason: "target-exists" });
  expect(all(app.db, "select slug from page_writes")).toEqual([{ slug: p.slug }]);
});

it("rejects an ordinary-looking source with same-space readers but unequal source ACL", () => {
  const { app, service } = stage();
  const sourceId = upsertSource(app, { ...localNote, uri: "note:restricted", text: "fixture source-only content" }).id;
  setVisibility(app, sourceId, "restricted", [a]);
  expect(can(app, a, "wiki.view", team)).toBe(true);
  expect(can(app, b, "wiki.view", team)).toBe(true);
  expect(sourceVisible(app, a, sourceId)).toBe(true);
  expect(sourceVisible(app, b, sourceId)).toBe(false);
  expect(service.preview(OWNER, { spaceId: team, sourceId })).toEqual({ outcome: "blocked", reason: "source-not-ordinary" });
  expect(all(app.db, "select id from pages")).toEqual([]);
});

it("rechecks current source ACL, audience changes and exact source version after preview", () => {
  const { app, selection, service } = stage();
  const p = service.preview(OWNER, selection);
  if (p.outcome !== "prepared") throw Error(p.reason);
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?, 'sources.view', 'space', ?, 'deny', ?, ?)",
    b, team, "2026-12-19T00:00:00.000Z", OWNER);
  expect(service.commit(OWNER, selection, p.revision)).toEqual({ outcome: "blocked", reason: "source-access-not-confirmed" });
  run(app.db, "delete from member_capability_overrides where user_id=?", b);
  const newReader = createUser(app, { id: "fixture-new-reader", name: "合成新成员" }).id;
  addMember(app, team, newReader, "reader");
  expect(service.commit(OWNER, selection, p.revision)).toEqual({ outcome: "blocked", reason: "revision-changed" });
  const rereview = service.preview(OWNER, selection);
  if (rereview.outcome !== "prepared") throw Error(rereview.reason);
  upsertSource(app, { ...localNote, text: "fixture source edition two" });
  expect(service.commit(OWNER, selection, rereview.revision)).toEqual({ outcome: "blocked", reason: "revision-changed" });
  expect(pageExists(app, team, p.slug)).toBe(false);
  expect(all(app.db, "select id from pages")).toEqual([]);
  expect(all(app.db, "select slug from page_writes")).toEqual([]);
});

it("rejects unsupported external and ambiguous texts without any network or caller-supplied evidence", () => {
  const { app, selection, service } = stage();
  expect(service.preview(a, selection)).toEqual({ outcome: "blocked", reason: "publisher" });
  const external = upsertSource(app, { ...localNote, kind: "doc", uri: "https://fixture.example.invalid/docx/synthetic", meta: { documentId: "fixture-doc" } }).id;
  expect(service.preview(OWNER, { spaceId: team, sourceId: external })).toEqual({ outcome: "blocked", reason: "unverified-content" });
  const unknown = upsertSource(app, { ...localNote, uri: "note:foreign-citations", text: "[其它证据](src:unknown)" }).id;
  expect(service.preview(OWNER, { spaceId: team, sourceId: unknown })).toEqual({ outcome: "blocked", reason: "unverified-content" });
  const forged = { ...selection, verified: true, body: "host cannot take this" };
  expect(service.preview(OWNER, forged)).toEqual({ outcome: "blocked", reason: "unverified-content" });
  expect(service.preview(OWNER, { spaceId: team, sourceId: "not-in-registry" })).toEqual({ outcome: "blocked", reason: "proof-unavailable" });
  expect(all(app.db, "select id from pages")).toEqual([]);
});

it("never overwrites an existing file, and a storage failure leaves no public file or write receipt", () => {
  const { app, selection, service } = stage();
  const p = service.preview(OWNER, selection);
  if (p.outcome !== "prepared") throw Error(p.reason);
  const file = pageFile(app, team, p.slug);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "# 保留现有合成文件\n");
  expect(service.commit(OWNER, selection, p.revision)).toEqual({ outcome: "blocked", reason: "target-exists" });
  expect(readPage(app, team, p.slug).meta.title).toBe("保留现有合成文件");
  rmSync(file);
  // The trigger succeeds; SQLite rejects at commit, after the pilot linked its actual file.
  exec(app.db, `create table fixture_publish_parent(id integer primary key);
    create table fixture_publish_child(parent integer references fixture_publish_parent(id) deferrable initially deferred);
    create trigger fixture_publish_fail after insert on pages begin insert into fixture_publish_child values(42); end;`);
  expect(service.commit(OWNER, selection, p.revision)).toEqual({ outcome: "blocked", reason: "proof-unavailable" });
  expect(pageExists(app, team, p.slug)).toBe(false);
  expect(all(app.db, "select slug from page_writes")).toEqual([]);
});
