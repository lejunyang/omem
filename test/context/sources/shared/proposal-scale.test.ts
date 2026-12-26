import { seqFlatMap, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import * as db from "../../../../src/core/db.ts";
import { one, run, tx } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { setVisibility, sourceVisibleViaEntry } from "../../../../src/kernel/identity/visibility.ts";
import { decideProposal, listVisibleProposals, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { entriesShownTo } from "../../../../src/context/sources/shared/access.ts";
import { sourceShareProposalKind as kind } from "../../../../src/context/sources/shared/provider.ts";
import "../../../../src/app/proposal-code.ts";

/**
 * Lists of share proposals for a reader the originals' limits keep out of most of them: hidden records
 * are left out before the LIMIT, so the work for a page does not grow with the history, and the
 * kind's `visibleTo` re-check reads permissions once per batch.
 */
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

type App = Awaited<ReturnType<typeof testApp>>;
type Row = Record<string, unknown>;
const caller = (userId: string) => ({ userId, runId: null });
const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();

async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["peer", "小赵"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await addMember(app, "project-a", "peer", "reader");
  return { app, own: personalSpaceId("writer") };
}

async function share(app: App, uri: string, title: string): Promise<{ p: Proposal; sourceId: string }> {
  const s = await upsertSource(app, { spaceId: personalSpaceId("writer"), kind: "chat", uri, title, text: `${title}的正文` });
  const offered = await submitProposal(app, caller("writer"),
    { kind: kind.id, input: { source: `src:${s.id}`, to: { level: "space", spaceId: "project-a" }, content: { continuous: true } } });
  const p = await decideProposal(app, caller("lead"), offered.ref, { action: "adopt", version: offered.version });
  return { p, sourceId: s.id };
}

function insert(app: App, table: string, ...rows: Row[]) {
  const columns = Object.keys(rows[0]);
  const marks = `(${columns.map(() => "?").join(",")})`;
  return run(app.db, `insert into ${table}(${columns.join(",")}) values${rows.map(() => marks).join(",")}`,
    ...rows.flatMap(row => columns.map(c => row[c])) as string[]);
}

/**
 * `count` more adopted shares cloned from one real share, each with its own restricted original
 * (viewer: peer) and live entry, created at `at(from + i)`.
 */
async function hiddenShares(app: App, template: { p: Proposal; sourceId: string }, count: number, from: number) {
  const source = (await one<Row>(app.db, "select * from sources where id=?", template.sourceId))!;
  const entry = (await one<Row>(app.db, "select * from source_entries where id=?", template.p.resultRefs[0].slice(4)))!;
  const proposal = (await one<Row>(app.db, "select * from proposals where kind=? and id=?", kind.id, template.p.ref.id))!;
  await tx(app.db, async () => {
    for (let i = 0; i < count; i += 50) {
      const batch = Array.from({ length: Math.min(50, count - i) }, (_, j) => from + i + j);
      await insert(app, "sources", ...batch.map(n => ({ ...source, id: `s_hidden_${n}`, uri: `chat:hidden/${n}`, visibility: "restricted" })));
      await insert(app, "source_viewers", ...batch.map(n => ({ source_id: `s_hidden_${n}`, user_id: "peer", evidence: "granted", at: at(0) })));
      await insert(app, "source_entries", ...batch.map(n => ({ ...entry, id: `se_hidden_${n}`, source_id: `s_hidden_${n}` })));
      await insert(app, "proposals", ...batch.map(n => ({ ...proposal, id: `p_hidden_${n}`, result_refs: JSON.stringify([`src:se_hidden_${n}`]), created_at: at(n) })));
    }
  });
}

const setCreated = (app: App, p: Proposal, n: number) => run(app.db, "update proposals set created_at=? where kind=? and id=?", at(n), p.ref.kind, p.ref.id);

/** 在翻译前统计查询，三种数据库走同一入口。 */
async function counted<T>(app: App, fn: () => Promise<T>): Promise<{ value: T; sql: string[] }> {
  const many = vi.spyOn(db, "all"), single = vi.spyOn(db, "one");
  try {
    const value = await fn();
    const sql = [...many.mock.calls, ...single.mock.calls].filter(([target]) => target === app.db).map(([, s]) => s.replace(/\s+/g, " "));
    return { value, sql };
  } finally { many.mockRestore(); single.mockRestore(); }
}

/** What the share kind's `visibleTo` is handed, batch by batch, while `fn` runs. */
async function batches<T>(fn: () => Promise<T>): Promise<{ value: T; sizes: number[] }> {
  const sizes: number[] = [];
  const visibleTo = kind.visibleTo!;
  kind.visibleTo = async (app, userId, proposals) => { sizes.push(proposals.length); return await visibleTo(app, userId, proposals); };
  try { return { value: await fn(), sizes }; } finally { kind.visibleTo = visibleTo; }
}

const perRow = (sql: string[]) => ({
  originals: sql.filter(s => /from sources where id = \?/.test(s)).length,
  viewers: sql.filter(s => /from source_viewers where source_id = \? and user_id = \?/.test(s)).length,
  listQueries: sql.filter(s => s.includes("from proposals p")).length,
});

async function pages(app: App, userId: string, limit: number, kindId?: string) {
  const out: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await listVisibleProposals(app, caller(userId), { limit, ...(kindId && { kind: kindId }), ...(cursor && { cursor }) });
    out.push(page.entries.map(p => `${p.ref.kind}/${p.ref.id}`));
    cursor = page.next ?? undefined;
  } while (cursor);
  return out;
}

it("一万条被藏起的分享：每页 50 条和 1 条都只查一次提议表，不逐条读原件和 viewer，查询数与只有 20 条时相同", async () => {
  const small = await setup(), large = await setup();
  const measure = async (app: App, hidden: number) => {
    // Two the reader may see, at both ends of the hidden history.
    const newest = await share(app, "chat:newest", "最新");
    const oldest = await share(app, "chat:oldest", "最早");
    const template = await share(app, "chat:template", "模板");
    await setVisibility(app, template.sourceId, "restricted", ["peer"]);
    await setCreated(app, newest.p, hidden + 10);
    await setCreated(app, template.p, 5);
    await setCreated(app, oldest.p, 0);
    await hiddenShares(app, template, hidden, 6);
    const out: Record<string, unknown> = {};
    for (const limit of [50, 1]) {
      const { value: { value: page, sql }, sizes } = await batches(() => counted(app, () =>
        listVisibleProposals(app, caller("reader"), { kind: kind.id, state: "applied", limit })));
      expect(page.entries.map(p => p.ref.id)).toEqual(limit === 50 ? [newest.p.ref.id, oldest.p.ref.id] : [newest.p.ref.id]);
      expect(page.next === null).toBe(limit === 50);
      expect(perRow(sql)).toEqual({ originals: 0, viewers: 0, listQueries: 1 });
      // The re-check sees only what the SQL let through: at most a page and one more.
      expect(sizes.length).toBe(1);
      expect(sizes[0]).toBeLessThanOrEqual(limit + 1);
      out[limit] = sql.length;
    }
    // The second page, past the whole hidden history, is again one list query.
    const first = await listVisibleProposals(app, caller("reader"), { kind: kind.id, limit: 1 });
    const { value: second, sql } = await counted(app, () => listVisibleProposals(app, caller("reader"), { kind: kind.id, limit: 1, cursor: first.next! }));
    expect(second.entries.map(p => p.ref.id)).toEqual([oldest.p.ref.id]);
    expect(second.next).toBeNull();
    expect(perRow(sql)).toEqual({ originals: 0, viewers: 0, listQueries: 1 });
    out.next = sql.length;
    // Someone in the viewer list sees every one of them, in order.
    const peer = await listVisibleProposals(app, caller("peer"), { kind: kind.id, limit: 200 });
    expect(peer.entries).toHaveLength(Math.min(200, hidden + 3));
    return out;
  };
  const few = await measure(small.app, 20);
  const many = await measure(large.app, 10_000);
  expect(many).toEqual(few);
  expect(Object.values(many).every(n => (n as number) < 60)).toBe(true);
}, 120_000);

it("跨种类同一时刻混排：被藏的分享夹在中间，每页 1 条一路翻完，顺序按时间、种类、id，不重不漏", async () => {
  const { app } = await setup();
  const visible = [await share(app, "chat:v1", "可见一"), await share(app, "chat:v2", "可见二")];
  const template = await share(app, "chat:template", "模板");
  await setVisibility(app, template.sourceId, "restricted", ["peer"]);
  await setCreated(app, template.p, 50);
  await hiddenShares(app, template, 300, 51);
  // Same moment as the first visible share: a memory record sorts before it, a wiki record after.
  const proposal = (await one<Row>(app.db, "select * from proposals where kind=? and id=?", kind.id, visible[0].p.ref.id))!;
  for (const [k, id] of [["memory.promote", "p_mem"], ["wiki.promote", "p_wiki"]])
    await insert(app, "proposals", { ...proposal, kind: k, id, change: "{}", result_refs: "[]", created_at: at(1000) });
  await setCreated(app, visible[0].p, 1000);
  // Hidden ones also at that moment, both sides of the visible share by id.
  for (const id of ["p_hidden_51", "p_hidden_52"]) await run(app.db, "update proposals set created_at=? where id=?", at(1000), id);
  await setCreated(app, visible[1].p, 1);
  const expected = ["memory.promote/p_mem", `${kind.id}/${visible[0].p.ref.id}`, "wiki.promote/p_wiki", `${kind.id}/${visible[1].p.ref.id}`];
  for (const limit of [1, 2, 50]) {
    const got = await pages(app, "reader", limit);
    expect(got.flat()).toEqual(expected);
    expect(got.slice(0, -1).every(page => page.length === limit)).toBe(true);
  }
  // Kinds without a visibility rule list exactly as before.
  expect((await pages(app, "reader", 1, "memory.promote")).flat()).toEqual(["memory.promote/p_mem"]);
  expect((await pages(app, "peer", 50)).flat()).toHaveLength(4 + 301);
});

it("一次查询的条目判断和逐条判断对每种原件、每个读者给出同样的结果", async () => {
  const { app, own } = await setup();
  await createUser(app, { id: "boss", name: "小钱", role: "owner" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await updateSpace(app, "project-b", { settings: { larkAccess: true } });
  await addMember(app, "project-b", "peer", "manager");
  await run(app.db, "insert into identities(user_id,channel,external_id,created_at) values('peer','lark','ou_peer',?)", new Date().toISOString());
  const doc = async (spaceId: string, documentId: string, meta: Record<string, unknown> = {}) => (await upsertSource(app,
    { spaceId, kind: "doc", uri: `https://tenant.larkoffice.com/docx/${documentId}`, title: documentId, text: "正文", meta: { documentId, ...meta } })).id;
  const plain = (await upsertSource(app, { spaceId: own, kind: "chat", uri: "chat:plain", title: "普通", text: "正文" })).id;
  const restricted = (await upsertSource(app, { spaceId: own, kind: "chat", uri: "chat:restricted", title: "受限", text: "正文" })).id;
  await setVisibility(app, restricted, "restricted", ["reader"]);
  const ownLark = await doc(own, "doc_own");
  await setVisibility(app, ownLark, "lark-access");
  const spaceLark = await doc("project-b", "doc_space");
  const restrictedB = (await upsertSource(app, { spaceId: "project-b", kind: "chat", uri: "chat:b", title: "B 受限", text: "正文" })).id;
  await setVisibility(app, restrictedB, "restricted", []);
  const open = await doc(own, "doc_open");
  await setVisibility(app, open, "lark-access");
  await run(app.db, "insert into lark_doc_public(token,obj_type,open,checked_at,ok) values('doc_open','docx',1,?,1)", new Date().toISOString());
  const perReader = await doc(own, "doc_reader", { perReader: true });
  const fresh = new Date().toISOString(), stale = new Date(Date.now() - 2 * 86400_000).toISOString();
  await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?),(?,?,?,?),(?,?,?,?)",
    ownLark, "reader", 1, fresh, ownLark, "peer", 0, fresh, spaceLark, "reader", 1, stale);
  const refs = [plain, restricted, ownLark, spaceLark, restrictedB, open, perReader, "missing"]
    .flatMap(originalId => ["project-a", "project-b"].map(entrySpaceId => ({ originalId, entrySpaceId })));
  const ids = await seqMap(refs, async (r, i) => {
    await insert(app, "source_entries", { id: `se_${i}`, space_id: r.entrySpaceId, source_id: r.originalId, created_by: "writer", created_at: at(i) });
    return `se_${i}`;
  });
  for (const user of ["writer", "lead", "reader", "peer", "boss"]) {
    const shown = await entriesShownTo(app, user, ids);
    // An entry whose original is gone is not shown, even to someone who sees every space.
    expect(ids.map(id => shown.has(id)), user).toEqual(await seqMap(refs, async r => r.originalId !== "missing" && await sourceVisibleViaEntry(app, user, r.originalId, r.entrySpaceId) === true));
  }
  // The cases above really differ: allowed, refused and unknown all occur.
  expect(new Set(await seqFlatMap(refs, r => seqMap(["reader", "peer"], async u => String(await sourceVisibleViaEntry(app, u, r.originalId, r.entrySpaceId)))))).toEqual(new Set(["true", "false", "check"]));
});
