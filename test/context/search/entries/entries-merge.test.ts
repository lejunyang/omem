import { all } from "../../../../src/core/db.ts";
import { afterEach, expect, it } from "vitest";
import { fakeEmbedder } from "../../../helpers.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { embedPending, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { search } from "../../../../src/context/search/search.ts";
import { hitFilter } from "../../../../src/kernel/identity/visibility.ts";
import { personalSpaceId } from "../../../../src/core/users.ts";
import { entriesFixture, find, done, type App } from "./entries-fixture.ts";

/**
 * Merging and showing entry hits: one chunk of an original counts once whichever routes and entries
 * found it, the entry shown is a stable one, and nothing that names the original rides along on
 * other hits. With entries off, search returns what it did before.
 */
const apps: App[] = [];
afterEach(() => { apps.splice(0).forEach(done); resetEmbedder(); });
afterEach(() => new Promise<void>(r => setImmediate(r)));
const setup = async () => { const f = await entriesFixture(); apps.push(f.app); return f; };

it("full text and vectors finding the same chunk of an entry count it once", async () => {
  const { app, original, sibling, share } = await setup();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  while (await embedPending(app) > 0) { /* embed every chunk */ }
  const entry = await share();
  const hits = await find(app, "lin");
  const ofEntry = hits.filter(h => h.sourceId === entry.id);
  expect(ofEntry.length).toBeGreaterThan(0);
  expect(new Set(ofEntry.map(h => h.id)).size).toBe(ofEntry.length);
  expect(ofEntry.some(h => h.via.includes("全文") && h.via.includes("语义"))).toBe(true);
  expect(JSON.stringify(hits)).not.toContain(original.id);
  expect(JSON.stringify(hits)).not.toContain(sibling.id);
});

it("several entries of one original, and the original readable itself, show each chunk once", async () => {
  const { app, own, original, share } = await setup();
  const first = await share("shop"), second = await share("shop-ops");
  const both = await find(app, "lin", { spaces: ["shop", "shop-ops"] });
  const shown = both.filter(h => h.sourceId === first.id || h.sourceId === second.id);
  // The first by target space and id.
  expect(new Set(shown.map(h => h.sourceId))).toEqual(new Set([first.id]));
  expect(new Set(shown.map(h => h.id)).size).toBe(shown.length);
  expect((await find(app, "lin", { spaces: ["shop-ops"] })).filter(h => h.sourceId === second.id).every(h => h.spaceId === "shop-ops")).toBe(true);
  // 小王 searching his own space and the team's: the original he may read itself is still shown as the entry, once per chunk.
  const mine = await find(app, "wang", { spaces: [own, "shop", "shop-ops"] });
  const ofOriginal = mine.filter(h => [original.id, first.id, second.id].includes(h.sourceId!));
  const chunks = await all<{ id: number; line_start: number; line_end: number }>(app.db, "select id, line_start, line_end from chunks where source_id=? order by id", original.id);
  expect(ofOriginal.map(h => h.id).sort()).toEqual(chunks.map(c => String(c.id)).sort());
  for (const h of ofOriginal) {
    const c = chunks.find(c => String(c.id) === h.id)!;
    expect(h).toMatchObject({ sourceId: first.id, spaceId: "shop", uri: `src:${first.id}`, lineStart: c.line_start, lineEnd: c.line_end });
  }
  expect(JSON.stringify(mine)).not.toContain(original.id);
  expect(JSON.stringify(ofOriginal)).not.toContain("notes/");
  // The same entry whichever of his spaces are named.
  expect(new Set((await find(app, "wang", { spaces: undefined })).filter(h => [original.id, first.id].includes(h.sourceId!)).map(h => h.sourceId))).toEqual(new Set([first.id]));
});

it("identical copies folded together name the entry, never the original", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  const twin = await upsertSource(app, { spaceId: "shop", kind: "note", uri: "shop/refund-copy.md", title: "退款流程（副本）",
    text: "# 退款流程\n先核对订单状态\n退款审核通过后提交退款单\n## 备注\n大额退款要二次确认" });
  const hits = await find(app, "lin");
  const folded = hits.flatMap(h => [...(h.sameAs ?? []), ...(h.elsewhere ?? [])]);
  expect(folded.length).toBeGreaterThan(0);
  expect(folded.every(s => s.sourceId === entry.id || s.sourceId === twin.id)).toBe(true);
  expect(folded.filter(s => s.sourceId === entry.id).every(s => s.spaceId === "shop" && !JSON.stringify(s).includes("notes/"))).toBe(true);
  expect(JSON.stringify(hits)).not.toContain(original.id);
});

it("a shared chat and the reader's own capture of it fold into one hit, the other named on it without the original", async () => {
  const { app, own, share } = await setup();
  const chat = "[10:00] 小王: 退款审核今天谁值班\n[10:01] 小林: 我来";
  const wangCopy = await upsertSource(app, { spaceId: own, kind: "chat", uri: "lark:oc_shopgroup", title: "示例商城群", text: chat });
  // 小林's capture went on a little longer: another text, the same chat.
  const linOwn = personalSpaceId("lin");
  const linCopy = await upsertSource(app, { spaceId: linOwn, kind: "chat", uri: "lark:oc_shopgroup", title: "示例商城群", text: `${chat}\n[10:05] 小陈: 好的` });
  const entry = await share("shop", wangCopy.id);
  const hits = await find(app, "lin", { spaces: [linOwn, "shop"] });
  const ofChat = hits.filter(h => h.sourceId === entry.id || h.sourceId === linCopy.id);
  expect(ofChat).toHaveLength(1);
  const other = ofChat[0].sourceId === entry.id ? { sourceId: linCopy.id, spaceId: linOwn } : { sourceId: entry.id, spaceId: "shop" };
  expect(ofChat[0].elsewhere).toEqual([expect.objectContaining(other)]);
  expect(JSON.stringify(hits)).not.toContain(wangCopy.id);
});

it("with entries off the results are what search returned before, hit for hit", async () => {
  const { app, own, team, share } = await setup();
  await share();
  const base = { userId: "lin", spaces: ["shop"], types: ["chunk" as const], record: false, visible: await hitFilter(app, "lin") };
  const before = await search(app, "退款审核", base);
  expect(before.map(h => h.sourceId)).toEqual([team.id]);
  expect(await search(app, "退款审核", { ...base, entries: false })).toEqual(before);
  // The owner searching everything: the same without the option as with it off.
  const owner = { userId: "owner", record: false };
  expect(await search(app, "退款审核", { ...owner, entries: false })).toEqual(await search(app, "退款审核", owner));
  expect((await search(app, "退款审核", { ...base, spaces: [own, "shop"] })).map(h => h.sourceId)).toEqual([team.id]);
});
