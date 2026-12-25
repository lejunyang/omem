import { afterEach, expect, it } from "vitest";
import { HttpError } from "../../../src/core/util.ts";
import { keptHere, setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { fedSearch, fedSource, serviceAccount, setShares } from "../../../src/kernel/peers/federation.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { entriesFixture, done, type App } from "./entries/entries-fixture.ts";

/**
 * Another server searching what is shared with it (docs/v2/restructure/proposals.md §2.5, P14a “联邦新测”):
 * federation passes `shared`, so search opens no share entry. A space shared with a service account does
 * not carry the originals shared into it: no entry id, no text of them, and `fedSource` on an entry id is
 * 404. The space's own materials still come back, so an empty result cannot pass for it.
 */
const apps: App[] = [];
afterEach(() => { apps.splice(0).forEach(done); });
afterEach(() => new Promise<void>(r => setImmediate(r)));

it("联邦检索不带条目：没有条目 id、没有个人原件的摘要，共享空间自己的材料照常返回；fedSource(条目 id) 为 404", async () => {
  const { app, own, original, team, share } = await entriesFixture();
  apps.push(app);
  // 小王's restricted note and an open one of his, both shared into 示例商城, which is shared with another server.
  await setVisibility(app, original.id, "restricted", ["wang"]);
  const open = await upsertSource(app, { spaceId: own, kind: "note", uri: "notes/open.md", title: "公开笔记", text: "退款审核的公开笔记" });
  const entries = [await share("shop", original.id), await share("shop", open.id)];
  const svc = await serviceAccount(app, "peer-a");
  await setShares(app, svc, [{ space: "shop", mode: "query", kinds: ["note"] }]);

  const hits = await fedSearch(app, svc, { query: "退款审核", limit: 30 });
  expect(hits.map(h => h.id)).toContain(team.id);
  expect(hits.every(h => h.space === "shop")).toBe(true);
  const out = JSON.stringify(hits);
  for (const id of [...entries.map(e => e.id), original.id, open.id]) expect(out).not.toContain(id);
  for (const text of ["先核对订单状态", "退款审核通过后提交退款单", "公开笔记"]) expect(out).not.toContain(text);

  const status = async (fn: () => unknown | Promise<unknown>) => { try { await fn(); } catch (error) { return error instanceof HttpError ? error.status : -1; } return 200; };
  for (const e of entries) expect(await status(() => fedSource(app, svc, e.id))).toBe(404);
  // The originals stay where they are: not shared, and the restricted one is kept here whatever entries exist.
  expect(await keptHere(app, original.id)).toBe(true);
  expect(await status(() => fedSource(app, svc, original.id))).toBe(403);
  expect(await status(() => fedSource(app, svc, open.id))).toBe(403);
  expect(await fedSource(app, svc, team.id)).toMatchObject({ id: team.id, space: "shop", text: "退款审核由客服发起" });
});
