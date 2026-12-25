import { afterEach, expect, it } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { hasAllSpaces } from "../../../../src/kernel/identity/permissions.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { entrySourcesFor } from "../../../../src/context/sources/shared/search.ts";
import { presentHits } from "../../../../src/context/search/present.ts";
import { entriesFixture, find, done, type App } from "./entries-fixture.ts";
import { pgMode } from "../../../helpers.ts";

/**
 * Who finds a shared original through search (docs/v2/restructure/proposals.md §2.5, P14a): the
 * readers of the entry's target space, as the entry, with the original's own limits; never through
 * spaces the caller names, never other material of the original's space.
 */
const apps: App[] = [];
afterEach(() => { apps.splice(0).forEach(done); });
afterEach(() => new Promise<void>(r => setImmediate(r)));
const setup = async () => { const f = await entriesFixture(); apps.push(f.app); return f; };

it("a reader of the target space finds the entry: entry id, target space, the original's lines", async () => {
  const { app, original, sibling, team, share } = await setup();
  const entry = await share();
  const hits = await find(app, "lin");
  // Every matching chunk of the original, as the entry, and the team's note: nothing else of 小王's space, not in the count either.
  const chunks = (app.db.prepare("select count(*) n from chunks where source_id=?").get(original.id) as { n: number }).n;
  expect(hits.filter(h => h.sourceId === entry.id)).toHaveLength(chunks);
  expect(hits).toHaveLength(chunks + 1);
  expect(new Set(hits.map(h => h.sourceId))).toEqual(new Set([entry.id, team.id]));
  const hit = hits.find(h => h.sourceId === entry.id)!;
  const line = app.db.prepare("select line_start, line_end from chunks where id=?").get(Number(hit.id)) as { line_start: number; line_end: number };
  expect(hit).toMatchObject({ spaceId: "shop", lineStart: line.line_start, lineEnd: line.line_end, uri: `src:${entry.id}`, title: "退款流程笔记" });
  expect(JSON.stringify(hits)).not.toContain(original.id);
  expect(JSON.stringify(hits)).not.toContain(sibling.id);
  expect(JSON.stringify(hits)).not.toContain("notes/");
});

it("someone outside the target space finds nothing of it, even naming the original's space", async () => {
  const { app, own, original, team, share } = await setup();
  await share();
  expect((await find(app, "zhou", { spaces: ["shop"] })).map(h => h.sourceId)).toEqual([]);
  expect((await find(app, "zhou", { spaces: [own, "shop"] })).map(h => h.sourceId)).toEqual([]);
  // A reader naming the personal space gets the entry only: the space grants nothing.
  const hits = await find(app, "lin", { spaces: [own, "shop"] });
  expect(new Set(hits.map(h => h.sourceId))).toEqual(new Set([(await entrySourcesFor(app, "lin", [own, "shop"]))[0].entryId, team.id]));
  expect(JSON.stringify(hits)).not.toContain(original.id);
});

it("explicit empty spaces, a federated search and no user give no entry and no text of the original", async () => {
  const { app, original, team, share } = await setup();
  await share();
  expect(await find(app, "lin", { spaces: [] })).toEqual([]);
  const shared = { spaces: ["shop"], allows: () => true, filter: () => () => true };
  const federated = await find(app, "lin", { shared, visible: undefined });
  expect(new Set(federated.map(h => h.sourceId))).toEqual(new Set([team.id]));
  expect(JSON.stringify(federated)).not.toContain("先核对订单状态");
  expect(await entrySourcesFor(app, "", ["shop"])).toEqual([]);
  const anonymous = await find(app, "", { visible: undefined });
  expect(JSON.stringify(anonymous)).not.toContain(original.id);
  expect(anonymous.every(h => h.uri !== undefined && !h.uri.startsWith("src:"))).toBe(true);
});

it("past two thousand shares the last one is still found, by its words and by its id", async () => {
  const { app, own, share } = await setup();
  await run(app.db, "begin");
  for (let i = 0; i < 2000; i++) await share("shop", (await upsertSource(app, { spaceId: own, kind: "note", uri: `notes/batch-${i}.md`, title: `批量笔记 ${i}`, text: `示例商城的第 ${i} 份笔记` })).id);
  await run(app.db, "commit");
  const last = await upsertSource(app, { spaceId: own, kind: "note", uri: "notes/last.md", title: "最后一份", text: "独有的蓝莓券核销规则" });
  // Entry ids start with the time: wait for the next millisecond so this one sorts after the others.
  for (const t = Date.now(); Date.now() === t;) { /* next millisecond */ }
  const entry = await share("shop", last.id);
  const order = (app.db.prepare("select id from source_entries where space_id='shop' and revoked_at is null order by id").all() as { id: string }[]).map(r => r.id);
  expect(order.indexOf(entry.id)).toBe(2000);
  expect((await find(app, "lin", {}, "蓝莓券")).map(h => h.sourceId)).toEqual([entry.id]);
  expect((await find(app, "lin", { sourceIds: [last.id] }, "蓝莓券")).map(h => h.sourceId)).toEqual([entry.id]);
}, pgMode ? 60_000 : undefined); // 在临时 PostgreSQL 实例上逐条建 2,001 份材料和分享。

it("source ids still limit the results", async () => {
  const { app, team, share } = await setup();
  await share();
  expect((await find(app, "lin", { sourceIds: [team.id] })).map(h => h.sourceId)).toEqual([team.id]);
});

it("a revoked entry or a deleted original is no longer found", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  expect((await find(app, "lin")).some(h => h.sourceId === entry.id)).toBe(true);
  await revokeEntry(app, "wang", entry.id, "");
  expect((await find(app, "lin")).some(h => h.sourceId === entry.id)).toBe(false);
  const again = await share();
  expect((await find(app, "lin")).some(h => h.sourceId === again.id)).toBe(true);
  await deleteSource(app, original.id);
  expect((await find(app, "lin")).some(h => h.sourceId === again.id)).toBe(false);
});

it("a per-reader copy put into source_entries by force is found by no one, not even someone who sees every space", async () => {
  const { app, own, share } = await setup();
  const copy = await upsertSource(app, { spaceId: own, kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_mine", title: "按读者采集的退款文档",
    text: "退款审核的飞书正文", meta: { documentId: "doc_mine", perReader: true, capturedBy: "wang" } });
  const entry = await share("shop", copy.id);
  expect(await hasAllSpaces(app, "owner")).toBe(true);
  for (const userId of ["lin", "owner"]) {
    const hits = await find(app, userId);
    expect(hits.some(h => h.sourceId === entry.id || h.sourceId === copy.id)).toBe(false);
  }
});

it("a restricted original: its viewers find it, other readers and the target's manager do not", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  await setVisibility(app, original.id, "restricted", ["lin"]);
  expect((await find(app, "lin")).some(h => h.sourceId === entry.id)).toBe(true);
  await run(app.db, "insert into space_members(space_id,user_id,role) values('shop','zhou','reader')");
  expect((await find(app, "zhou")).some(h => h.sourceId === entry.id)).toBe(false);
  expect((await find(app, "chen")).some(h => h.sourceId === entry.id)).toBe(false);
});

it("a Feishu document not yet checked for this reader: the title and a hint, no text", async () => {
  const { app, own, share } = await setup();
  const doc = await upsertSource(app, { spaceId: own, kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_flow", title: "退款方案",
    text: "退款审核的飞书方案正文", meta: { documentId: "doc_flow" } });
  await setVisibility(app, doc.id, "lark-access");
  const entry = await share("shop", doc.id);
  const hits = await find(app, "lin");
  const hit = hits.find(h => h.sourceId === entry.id)!;
  // An http link names the document, not where it is kept: it stays.
  expect(hit).toMatchObject({ title: "退款方案", access: "check", spaceId: "shop", uri: "https://tenant.larkoffice.com/docx/doc_flow" });
  expect(hit.snippet).not.toContain("飞书方案正文");
  expect((await presentHits(app, hits, "退款审核")).find(h => h.sourceId === entry.id)!.display.text).not.toContain("飞书方案正文");
});
