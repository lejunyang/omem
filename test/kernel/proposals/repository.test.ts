import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { all, migrations, one, openDb, run } from "../../../src/core/db.ts";
import { v282 } from "../../../src/kernel/db/migrations/0282.ts";
import { testApp, pgMode } from "../../helpers.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { App } from "../../../src/core/app.ts";
import { postgresDriver } from "../../../src/kernel/db/sql-driver/open.ts";
import { initSchema, migrateSchema } from "../../../src/kernel/db/sql-driver/schema.ts";
import { startPostgres } from "../../postgres-instance.ts";
import { decodeProposalCursor, insertProposal, listMergedProposals, listProposals,
  ProposalConflictError, readProposal, updateProposalState } from "../../../src/kernel/proposals/repository.ts";
import type { Proposal, ProposalKind, ProposalQuery } from "../../../src/kernel/proposals/types.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function home() { const dir = mkdtempSync(join(tmpdir(), "omem-proposals-")); homes.push(dir); return dir; }

it("新库直接有提议表，只有两个业务索引", () => {
  const app = testApp();
  try {
    expect(all(app.db, "select * from proposals")).toEqual([]);
    if (pgMode) {
      expect(one(app.db, "select version from omem_schema_version")).toEqual({ version: migrations.length });
    } else {
      expect(one(app.db, "pragma user_version")).toEqual({ user_version: migrations.length });
      expect(all<{ name: string }>(app.db, "select name from sqlite_schema where type='index' and tbl_name='proposals' and sql is not null order by name")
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

it("按 kind + id 存取完整候选快照，同 id 的不同种类互不覆盖", () => {
  const app = testApp(), first = entry("memory", "same"), second = entry("page", "same");
  try {
    expect(insertProposal(app.db, first)).toEqual(first);
    insertProposal(app.db, second);
    expect(readProposal(app.db, first.ref)).toEqual(first);
    expect(readProposal(app.db, second.ref)).toEqual(second);
    expect(readProposal(app.db, { kind: "missing", id: "same" })).toBeUndefined();
    expect(() => insertProposal(app.db, first)).toThrow();
    expect(readProposal(app.db, first.ref)).toEqual(first);
  } finally { app.db.close(); }
});

it("version 不匹配不写入，匹配时原子更新状态、决定与成果并换版本", () => {
  const app = testApp(), original = entry("memory", "versioned");
  try {
    insertProposal(app.db, original);
    const before = one(app.db, "select * from proposals where kind=? and id=?", original.ref.kind, original.ref.id);
    expect(() => updateProposalState(app.db, original.ref, "stale", { state: "rejected", resultRefs: ["bad"] })).toThrow(ProposalConflictError);
    try { updateProposalState(app.db, original.ref, "stale", { state: "rejected" }); }
    catch (error) { expect(error).toMatchObject({ code: "PROPOSAL_VERSION_CONFLICT", statusCode: 409 }); }
    expect(one(app.db, "select * from proposals where kind=? and id=?", original.ref.kind, original.ref.id)).toEqual(before);
    const decided = { by: "manager", at: "2026-12-02T12:00:00.000Z" };
    const next = updateProposalState(app.db, original.ref, original.version, { state: "applied", decided,
      decision: null, expiresAt: null, undoUntil: "2026-12-09T12:00:00.000Z", resultRefs: ["mem:result"] });
    expect(next).not.toBe(original.version);
    expect(readProposal(app.db, original.ref)).toEqual({ ...original, state: "applied", nativeState: "applied",
      version: next, decided, decision: null, undoUntil: "2026-12-09T12:00:00.000Z", resultRefs: ["mem:result"] });
    expect(() => updateProposalState(app.db, original.ref, original.version, { state: "rejected" })).toThrow(ProposalConflictError);
    expect(() => updateProposalState(app.db, { kind: "missing", id: "missing" }, "v1", { state: "expired" })).toThrow(ProposalConflictError);
  } finally { app.db.close(); }
});

it("draft 可没有目标，转 pending 时必须同时写入目标，失败保留原版本", () => {
  const app = testApp(), draft: NewProposal = { ...entry("memory", "draft"), state: "draft", nativeState: "draft", to: null,
    origin: { type: "host", userId: "creator", runId: null }, decision: null };
  try {
    insertProposal(app.db, draft);
    expect(readProposal(app.db, draft.ref)).toEqual(draft);
    expect(() => updateProposalState(app.db, draft.ref, "v1", { state: "pending" })).toThrow();
    expect(readProposal(app.db, draft.ref)).toEqual(draft);
    const version = updateProposalState(app.db, draft.ref, "v1", { state: "pending", to: { level: "library" } });
    expect(readProposal(app.db, draft.ref)).toMatchObject({ state: "pending", to: { level: "library" }, version });
    expect(() => insertProposal(app.db, { ...entry("memory", "invalid"), to: null })).toThrow();
  } finally { app.db.close(); }
});

it("按状态、种类和空间筛选，并按时间游标分页", () => {
  const app = testApp();
  try {
    insertProposal(app.db, entry("page", "newer", "2026-12-02T12:00:00.000Z"));
    insertProposal(app.db, entry("memory", "same"));
    insertProposal(app.db, { ...entry("memory", "older", "2026-11-30T12:00:00.000Z"), state: "rejected", nativeState: "rejected" });
    expect(listProposals(app.db, { state: "pending", kind: "memory", limit: 10 }).entries.map(p => p.ref.id)).toEqual(["same"]);
    expect(listProposals(app.db, { space: "private", limit: 10 }).entries).toHaveLength(3);
    expect(listProposals(app.db, { space: "project-a", limit: 10 }).entries).toHaveLength(3);
    expect(listProposals(app.db, { space: "other", limit: 10 })).toEqual({ entries: [], next: null });
    const first = listProposals(app.db, { limit: 1 });
    expect(first.entries[0].ref.id).toBe("newer");
    const second = listProposals(app.db, { limit: 1, cursor: first.next! });
    expect(second.entries[0].ref.id).toBe("same");
    const third = listProposals(app.db, { limit: 1, cursor: second.next! });
    expect(third.entries[0].ref.id).toBe("older");
    expect(third.next).toBeNull();
    expect(() => listProposals(app.db, { limit: 0 })).toThrow(/条数/);
    expect(() => listProposals(app.db, { limit: 201 })).toThrow(/条数/);
    expect(() => listProposals(app.db, { limit: 1, cursor: Buffer.from('[1,2,3]').toString('base64url') })).toThrow(/游标/);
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
  const app = testApp(), caller = { userId: "reader", runId: null };
  const left = originalProvider("alpha", [entry("alpha", "recent", "2026-12-02T12:00:00.000Z"),
    { ...entry("alpha", "a"), nativeState: "merged" }, entry("alpha", "same"), entry("alpha", "old", "2026-11-30T12:00:00.000Z")]);
  const right = originalProvider("omega", [entry("omega", "recent", "2026-12-02T12:00:00.000Z"), entry("omega", "same")]);
  try {
    insertProposal(app.db, entry("middle", "same"));
    insertProposal(app.db, entry("middle", "z"));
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

// The version that added the proposals table; later core migrations are not part of this upgrade.
const PROPOSALS = migrations.indexOf(v282[0]) + 1;

it("SQLite 从上一版升级，只新增提议表和索引，旧表及数据原样保留", () => {
  const path = join(home(), "old.sqlite");
  const old = openDb(path, { through: PROPOSALS - 1 });
  run(old, "insert into kv(key,value) values('proposal-fixture','kept')");
  const before = all(old, "select type,name,tbl_name,sql from sqlite_schema order by type,name");
  old.close();
  const upgraded = openDb(path, { through: PROPOSALS });
  try {
    expect(all(upgraded, "select type,name,tbl_name,sql from sqlite_schema where tbl_name <> 'proposals' order by type,name")).toEqual(before);
    expect(one(upgraded, "select value from kv where key='proposal-fixture'")).toEqual({ value: "kept" });
    expect(all(upgraded, "select * from proposals")).toEqual([]);
    expect(one(upgraded, "pragma user_version")).toEqual({ user_version: PROPOSALS });
  } finally { upgraded.close(); }
  const reopened = openDb(path, { through: PROPOSALS });
  try { expect(all(reopened, "select * from proposals")).toEqual([]); } finally { reopened.close(); }
});

describe.skipIf(!pgMode)("PostgreSQL 生成脚本", () => {
  it("基线可初始化，上一版通过真实升级入口只增加新表并保留旧结构和数据", async () => {
    const pg = await startPostgres(), target = home();
    writeFileSync(join(target, "config.json"), JSON.stringify({ database: { backend: "postgres", postgres: { ...pg.connection, database: pg.createDatabase("proposal_upgrade") } } }));
    const driver = postgresDriver(target, loadConfig(target));
    const catalogue = `select c.relname,a.attname,a.atttypid,a.attnotnull from pg_class c
      join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid
      where n.nspname='public' and c.relname <> 'proposals' and c.relname not like 'proposals_%'
      and a.attnum > 0 and not a.attisdropped order by c.relname,a.attnum`;
    try {
      expect(initSchema(driver, "ts_rank")).toEqual({ version: migrations.length });
      driver.nativeScript(`drop table proposals; update omem_schema_version set version=${PROPOSALS - 1};`);
      driver.native("insert into kv(key,value) values('proposal-fixture','kept')");
      const before = driver.native(catalogue);
      expect(() => App.open(target)).toThrow(/结构版本/);
      expect(migrateSchema(driver, { required: PROPOSALS })).toEqual({ from: PROPOSALS - 1, to: PROPOSALS, applied: [PROPOSALS] });
      expect(driver.native(catalogue)).toEqual(before);
      expect(driver.native("select value from kv where key='proposal-fixture'")).toEqual([{ value: "kept" }]);
      // Tables of later versions came with the baseline and were never dropped.
      driver.nativeScript(`update omem_schema_version set version=${migrations.length};`);
      const app = App.open(target);
      try { expect(all(app.db, "select * from proposals")).toEqual([]); } finally { app.db.close(); }
      expect(migrateSchema(driver).applied).toEqual([]);
    } finally { driver.close(); pg.stop(); }
  }, 120000);
});
