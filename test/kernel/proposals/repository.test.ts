import { expect, it, vi } from "vitest";
import { all, one, SCHEMA_VERSION } from "../../../src/core/db.ts";
import { mysqlMode } from "../../test-database.ts";
import { testApp, pgMode } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { decodeProposalCursor, insertProposal, listMergedProposals, listProposals,
  ProposalConflictError, readProposal, updateProposalState } from "../../../src/kernel/proposals/repository.ts";
import type { Proposal, ProposalKind, ProposalQuery } from "../../../src/kernel/proposals/types.ts";

it("新库直接有提议表，只有两个业务索引", async () => {
  const app = await testApp();
  try {
    expect(await all(app.db, "select * from proposals")).toEqual([]);
    if (mysqlMode) {
      expect(await one(app.db, "select version from omem_schema_version")).toEqual({ version: SCHEMA_VERSION });
      const keys = await all(app.db, "select distinct index_name as name from information_schema.statistics where table_schema=database() and table_name='proposals' and non_unique=1 order by name");
      expect(keys).toEqual([{ name: "proposals_kind_time" }, { name: "proposals_state_time" }]);
    } else if (pgMode) {
      expect(await one(app.db, "select version from omem_schema_version")).toEqual({ version: SCHEMA_VERSION });
    } else {
      expect(await one(app.db, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect((await all<{ name: string }>(app.db, "select name from sqlite_schema where type='index' and tbl_name='proposals' and sql is not null order by name"))
        .map(row => row.name)).toEqual(["proposals_kind_time", "proposals_state_time"]);
    }
  } finally { app.db.close(); }
});

type NewProposal = Proposal & { origin: Proposal["origin"] & { userId: string } };
function entry(kind: string, id: string, at = "2026-12-01T12:00:00.000Z"): NewProposal {
  return { ref: { kind, id }, from: { level: "personal", userId: "creator", spaceId: "private" },
    to: { level: "space", spaceId: "project-a" }, title: "共享候选", change: { text: "候选快照" },
    origin: { type: "agent", userId: "creator", runId: "example-run" },
    evidence: { refs: ["src:example#L1-L2"], usage: { runs: 3, days: 2 },
      published: [{ ref: "mem:example", version: "v1", text: "已发布快照" }] },
    state: "pending", nativeState: "pending", version: "v1", decision: { action: "space.manage", spaceId: "project-a" },
    decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: at };
}

it("按 kind + id 存取完整候选快照，同 id 的不同种类互不覆盖", async () => {
  const app = await testApp(), first = entry("memory", "same"), second = entry("page", "same");
  try {
    expect(await insertProposal(app.db, first)).toEqual(first);
    await insertProposal(app.db, second);
    expect(await readProposal(app.db, first.ref)).toEqual(first);
    expect(await readProposal(app.db, second.ref)).toEqual(second);
    expect(await readProposal(app.db, { kind: "missing", id: "same" })).toBeUndefined();
    await expect(() => insertProposal(app.db, first)).rejects.toThrow();
    expect(await readProposal(app.db, first.ref)).toEqual(first);
  } finally { app.db.close(); }
});

it("version 不匹配不写入，匹配时原子更新状态、决定与成果并换版本", async () => {
  const app = await testApp(), original = entry("memory", "versioned");
  try {
    await insertProposal(app.db, original);
    const before = await one(app.db, "select * from proposals where kind=? and id=?", original.ref.kind, original.ref.id);
    await expect(() => updateProposalState(app.db, original.ref, "stale", { state: "rejected", resultRefs: ["bad"] })).rejects.toThrow(ProposalConflictError);
    try { await updateProposalState(app.db, original.ref, "stale", { state: "rejected" }); }
    catch (error) { expect(error).toMatchObject({ code: "PROPOSAL_VERSION_CONFLICT", statusCode: 409 }); }
    expect(await one(app.db, "select * from proposals where kind=? and id=?", original.ref.kind, original.ref.id)).toEqual(before);
    const decided = { by: "manager", at: "2026-12-02T12:00:00.000Z" };
    const next = await updateProposalState(app.db, original.ref, original.version, { state: "applied", decided,
      decision: null, expiresAt: null, undoUntil: "2026-12-09T12:00:00.000Z", resultRefs: ["mem:result"] });
    expect(next).not.toBe(original.version);
    expect(await readProposal(app.db, original.ref)).toEqual({ ...original, state: "applied", nativeState: "applied",
      version: next, decided, decision: null, undoUntil: "2026-12-09T12:00:00.000Z", resultRefs: ["mem:result"] });
    await expect(() => updateProposalState(app.db, original.ref, original.version, { state: "rejected" })).rejects.toThrow(ProposalConflictError);
    await expect(() => updateProposalState(app.db, { kind: "missing", id: "missing" }, "v1", { state: "expired" })).rejects.toThrow(ProposalConflictError);
  } finally { app.db.close(); }
});

it("draft 可没有目标，转 pending 时必须同时写入目标，失败保留原版本", async () => {
  const app = await testApp(), draft: NewProposal = { ...entry("memory", "draft"), state: "draft", nativeState: "draft", to: null,
    origin: { type: "host", userId: "creator", runId: null }, decision: null };
  try {
    await insertProposal(app.db, draft);
    expect(await readProposal(app.db, draft.ref)).toEqual(draft);
    await expect(() => updateProposalState(app.db, draft.ref, "v1", { state: "pending" })).rejects.toThrow();
    expect(await readProposal(app.db, draft.ref)).toEqual(draft);
    const version = await updateProposalState(app.db, draft.ref, "v1", { state: "pending", to: { level: "library" } });
    expect(await readProposal(app.db, draft.ref)).toMatchObject({ state: "pending", to: { level: "library" }, version });
    await expect(() => insertProposal(app.db, { ...entry("memory", "invalid"), to: null })).rejects.toThrow();
  } finally { app.db.close(); }
});

it("按状态、种类和空间筛选，并按时间游标分页", async () => {
  const app = await testApp();
  try {
    await insertProposal(app.db, entry("page", "newer", "2026-12-02T12:00:00.000Z"));
    await insertProposal(app.db, entry("memory", "same"));
    await insertProposal(app.db, { ...entry("memory", "older", "2026-11-30T12:00:00.000Z"), state: "rejected", nativeState: "rejected" });
    expect((await listProposals(app.db, { state: "pending", kind: "memory", limit: 10 })).entries.map(p => p.ref.id)).toEqual(["same"]);
    expect((await listProposals(app.db, { space: "private", limit: 10 })).entries).toHaveLength(3);
    expect((await listProposals(app.db, { space: "project-a", limit: 10 })).entries).toHaveLength(3);
    expect(await listProposals(app.db, { space: "other", limit: 10 })).toEqual({ entries: [], next: null });
    const first = await listProposals(app.db, { limit: 1 });
    expect(first.entries[0].ref.id).toBe("newer");
    const second = await listProposals(app.db, { limit: 1, cursor: first.next! });
    expect(second.entries[0].ref.id).toBe("same");
    const third = await listProposals(app.db, { limit: 1, cursor: second.next! });
    expect(third.entries[0].ref.id).toBe("older");
    expect(third.next).toBeNull();
    await expect(() => listProposals(app.db, { limit: 0 })).rejects.toThrow(/条数/);
    await expect(() => listProposals(app.db, { limit: 201 })).rejects.toThrow(/条数/);
    await expect(() => listProposals(app.db, { limit: 1, cursor: Buffer.from('[1,2,3]').toString('base64url') })).rejects.toThrow(/游标/);
  } finally { app.db.close(); }
});

function originalProvider(id: string, entries: Proposal[]): ProposalKind {
  const list = vi.fn(async (_app: App, query: ProposalQuery) => {
    const cursor = query.cursor ? decodeProposalCursor(query.cursor) : null;
    const candidates = entries.filter(p => (!query.state || p.state === query.state) && (!cursor ||
      p.createdAt < cursor.createdAt || (p.createdAt === cursor.createdAt &&
      (p.ref.kind > cursor.kind || (p.ref.kind === cursor.kind && p.ref.id > cursor.id)))));
    return { entries: candidates.slice(0, query.limit), next: null };
  });
  return { id, label: id, list, read: async () => { throw new Error("没有这条提议"); },
    decision: () => null, validate: async () => {}, preview: async () => [],
    summary: proposal => ({ text: proposal.title, link: null }) };
}

it.each([1, 2, 3, 4, 7, 200])("两路原表加新表按时间、kind、id 稳定翻页，不丢不重（limit=%s）", async limit => {
  const app = await testApp(), caller = { userId: "reader", runId: null };
  const left = originalProvider("alpha", [entry("alpha", "recent", "2026-12-02T12:00:00.000Z"),
    { ...entry("alpha", "a"), nativeState: "merged" }, entry("alpha", "same"), entry("alpha", "old", "2026-11-30T12:00:00.000Z")]);
  const right = originalProvider("omega", [entry("omega", "recent", "2026-12-02T12:00:00.000Z"), entry("omega", "same")]);
  try {
    await insertProposal(app.db, entry("middle", "same"));
    await insertProposal(app.db, entry("middle", "z"));
    const seen: Proposal[] = [];
    let cursor: string | undefined;
    for (let count = 0; count < 10; count++) {
      const result = await listMergedProposals(app, [right, left], { limit, cursor }, caller);
      expect(result.entries.length).toBeLessThanOrEqual(limit);
      seen.push(...result.entries);
      if (result.next === null) break;
      cursor = result.next;
      expect(count).toBeLessThan(9);
    }
    expect(seen.map(p => `${p.createdAt}/${p.ref.kind}/${p.ref.id}`)).toEqual([
      "2026-12-02T12:00:00.000Z/alpha/recent", "2026-12-02T12:00:00.000Z/omega/recent",
      "2026-12-01T12:00:00.000Z/alpha/a", "2026-12-01T12:00:00.000Z/alpha/same",
      "2026-12-01T12:00:00.000Z/middle/same", "2026-12-01T12:00:00.000Z/middle/z",
      "2026-12-01T12:00:00.000Z/omega/same", "2026-11-30T12:00:00.000Z/alpha/old"]);
    expect(new Set(seen.map(p => `${p.ref.kind}/${p.ref.id}`)).size).toBe(seen.length);
    expect(seen.find(p => p.ref.id === "a")!.nativeState).toBe("merged");
    for (const provider of [left, right]) expect(provider.list).toHaveBeenCalledWith(app, expect.objectContaining({ limit: limit + 1 }), caller);
    expect((await listMergedProposals(app, [left, right], { limit, kind: "middle" }, caller)).entries.every(p => p.ref.kind === "middle")).toBe(true);
    expect((await listMergedProposals(app, [left, right], { limit, state: "expired" }, caller))).toEqual({ entries: [], next: null });
  } finally { app.db.close(); }
});
