import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { decideProposal, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { listAliases, mergeDuplicateDocs } from "../../../../src/context/sources/links/duplicates.ts";
import { listEntries, readEntry, revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { getEntry } from "../../../../src/context/sources/shared/entries.ts";
import { sourceShareProposalKind as kind } from "../../../../src/context/sources/shared/provider.ts";
import "../../../../src/app/proposal-code.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

const ORIGIN = "https://tenant.larkoffice.com";
const BODY = "# 退款规则\n退款按已发货行计算。";
const caller = (userId: string) => ({ userId, runId: null });

/** The owner's personal space holds a /docx/ copy and a /wiki/ copy of the same document, as older captures left them. */
async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["outsider", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  const own = personalSpaceId("writer");
  const docx = (await upsertSource(app, { spaceId: own, kind: "doc", uri: `${ORIGIN}/docx/dxA`, title: "退款方案", text: BODY,
    meta: { via: "lark-cli", url: `${ORIGIN}/docx/dxA`, token: "dxA", documentId: "dxA" } })).id;
  const wiki = (await upsertSource(app, { spaceId: own, kind: "doc", uri: `${ORIGIN}/wiki/wnA`, title: "退款方案", text: `${BODY}\n知识库版`,
    meta: { via: "lark-cli", url: `${ORIGIN}/wiki/wnA`, token: "wnA", documentId: "dxA", wikiNodeToken: "wnA", wikiSpaceId: "kb" } })).id;
  /** Share one copy to project A through the proposal (offer by the owner, adopted by the manager); the entry. */
  const share = async (sourceId: string, at: string) => {
    const p = await submitProposal(app, caller("writer"), { kind: kind.id,
      input: { source: `src:${sourceId}`, to: { level: "space" as const, spaceId: "project-a" }, content: { continuous: true } } });
    const done: Proposal = await decideProposal(app, caller("lead"), p.ref, { action: "adopt", version: p.version });
    const id = done.resultRefs[0].slice(4);
    await run(app.db, "update source_entries set created_at=? where id=?", at, id);
    return id;
  };
  return { app, own, docx, wiki, share };
}
const live = (app: Awaited<ReturnType<typeof testApp>>) => all<{ id: string; source_id: string }>(app.db, "select id,source_id from source_entries where revoked_at is null");
const rejects = async (p: Promise<unknown>) => { try { await p; } catch (error) { return error instanceof HttpError ? error.status : -1; } return 200; };

it("两个副本分别分享到同一空间后合并：只留建得早的一条，另一条记下并到哪条；主人收回后所有旧条目都读不到正文", async () => {
  const { app, own, docx, wiki, share } = await setup();
  const early = await share(docx, "2026-01-01T00:00:00.000Z");
  const later = await share(wiki, "2026-01-02T00:00:00.000Z");
  expect(await live(app)).toHaveLength(2);

  expect(await mergeDuplicateDocs(app, { space: own, dryRun: false })).toMatchObject({ merged: 1 });
  // One live entry, now on the kept copy; the other stays as a revoked row with its reason.
  expect(await live(app)).toEqual([{ id: early, source_id: wiki }]);
  expect(await all(app.db, "select id from source_entries")).toHaveLength(2);
  const closed = (await getEntry(app, later))!;
  expect(closed).toMatchObject({ sourceId: wiki, revokedBy: null });
  expect(closed.revokeReason).toContain("因材料合并撤销");
  expect(closed.revokeReason).toContain(early);
  expect((await listAliases(app))[0].detail).toMatchObject({ entries: [{ revoked: later, into: early }] });
  // The store keeps it to one: a second live row for the pair is refused.
  await expect(() => run(app.db, "insert into source_entries(id,space_id,source_id,proposal_id,created_by,created_at) values('se_dup','project-a',?,null,'writer','2026-01-03T00:00:00.000Z')", wiki)).rejects.toThrow();

  // Reading: the kept entry gives the kept copy's text; the merged-away id says revoked, not redirected.
  expect((await readEntry(app, "reader", early)).text).toBe(`${BODY}\n知识库版`);
  const old = await readEntry(app, "reader", later);
  expect(old).toMatchObject({ state: "revoked", text: null });
  expect(old.entry.revoked?.reason).toContain(early);
  expect((await listEntries(app, "reader", "project-a", 50)).map(e => e.id)).toEqual([early]);
  expect(await rejects(readEntry(app, "outsider", early))).toBe(404);

  // Taking the share back through either old id closes the pair: no id gives text afterwards.
  await revokeEntry(app, "writer", later, "");
  expect(await live(app)).toEqual([]);
  for (const id of [early, later]) expect(await readEntry(app, "reader", id)).toMatchObject({ state: "revoked", text: null });
  expect(await getEntry(app, early)).toMatchObject({ revokedBy: "writer", revokeReason: "分享人收回了分享" });
  expect(await rejects(Promise.resolve().then(() => revokeEntry(app, "writer", early, "")))).toBe(409);
});

it("合并前只有一个副本分享过：合并后仍是一条有效条目，经它照常读到保留副本的正文", async () => {
  const { app, own, docx, wiki, share } = await setup();
  const entry = await share(docx, "2026-01-01T00:00:00.000Z");
  expect(await mergeDuplicateDocs(app, { space: own, dryRun: false })).toMatchObject({ merged: 1 });
  expect(await live(app)).toEqual([{ id: entry, source_id: wiki }]);
  expect((await one<{ n: number }>(app.db, "select count(*) n from source_entries where revoked_at is not null"))?.n).toBe(0);
  expect((await listAliases(app))[0].detail).not.toHaveProperty("entries");
  expect(await readEntry(app, "reader", entry)).toMatchObject({ state: "active", text: `${BODY}\n知识库版`, entry: { originalId: wiki } });
  expect((await listEntries(app, "reader", "project-a", 50)).map(e => e.id)).toEqual([entry]);
});
