import * as queries from "../../../src/core/db.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { all, run } from "../../../src/core/db.ts";
import { ensureDefaultSchedules, listSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { __testHandlers, getRun, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { coverageFor, runCoverage } from "../../../src/context/wiki/coverage.ts";
import * as generation from "../../../src/context/wiki/generate.ts";
import { citeCounts } from "../../../src/context/sources/links/cites.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { runPeerCommand } from "../../../src/kernel/peers/peer-exec.ts";
import { testApp } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const at = () => new Date().toISOString();
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
async function doc(id: string, space = "personal", fields: Record<string, string | null> = {}) {
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,attention,attention_by) values(?,?,'doc',?,?,'hash','正文',?,?,'focus','agent')", id, space, `docs/${id}`, id, at(), at());
  for (const [key, value] of Object.entries(fields)) {
    if (!['kind', 'attention', 'attention_by', 'node_level', 'node_level_by', 'deleted_at', 'updated_at', 'uri', 'meta'].includes(key)) throw new Error(key);
    await run(app.db, `update sources set ${key} = ? where id = ?`, value, id);
  }
  return id;
}
async function item(id: string, refs: string[]) {
  await run(app.db, "insert into items(id,space_id,kind,title,source_refs,created_at,updated_at) values(?,'personal','todo',?,?,?,?)", id, id, JSON.stringify(refs), at(), at());
}
async function attempt(id: string, days: number) {
  await run(app.db, "insert into wiki_coverage_tries values('personal',?,?, 'generation')", id, ago(days));
}

let personal: NonNullable<Awaited<ReturnType<typeof coverageFor>>>;
beforeEach(async () => { app = await testApp(); personal = (await coverageFor(app, "personal", "owner"))!; });
afterEach(() => { vi.restoreAllMocks(); app.db.close(); });

describe("重点文档覆盖", () => {
  it("resolves own and folder levels with attention's precedence, excluding non-documents and deleted originals", async () => {
    await doc('own', 'personal', { attention_by: 'owner' });
    await doc('folder', 'personal', { attention: null, attention_by: null, node_level: 'focus', node_level_by: 'owner' });
    await doc('owner-folder', 'personal', { attention: 'normal', node_level: 'focus', node_level_by: 'owner' });
    await doc('owner-ignore', 'personal', { attention: 'ignore', attention_by: 'owner', node_level: 'focus', node_level_by: 'agent' });
    await doc('folder-ignore', 'personal', { node_level: 'ignore', node_level_by: 'owner' });
    await doc('normal', 'personal', { attention: null });
    for (const kind of ['chat', 'code', 'conversation', 'activity', 'work', 'image']) await doc(kind, 'personal', { kind });
    await doc('deleted', 'personal', { deleted_at: at() });
    expect(await personal.totals()).toEqual({ covered: 0, total: 3 });
    expect((await personal.uncovered(20)).map((r) => r.sourceId).sort()).toEqual(['folder', 'own', 'owner-folder']);
    expect((await personal.uncovered(20)).find((r) => r.sourceId === 'folder')?.ownerSet).toBe(true);
  });

  it("excludes whole-document confirmed no-search notes, but keeps partial, pending, rejected and stale notes", async () => {
    for (const id of ['excluded', 'partial', 'pending', 'rejected', 'stale']) {
      await doc(id);
      await run(app.db, "insert into source_notes(source_id,kind,by,status,line_start,stale_at,created_at) values(?,'exclude','agent',?,?,?,?)",
        id, id === 'pending' ? 'pending' : id === 'rejected' ? 'rejected' : 'confirmed', id === 'partial' ? 1 : null, id === 'stale' ? at() : null, at());
    }
    expect((await personal.totals()).total).toBe(4);
  });

  it("counts any page citation once for coverage, including pages in other spaces", async () => {
    await doc('covered'); await doc('missing');
    await run(app.db, "insert into page_cites(page_id,source_id) values('other/page','covered'),('other/page','covered')");
    expect(await personal.totals()).toEqual({ covered: 1, total: 2 });
    expect((await personal.uncovered(20)).map((r) => r.sourceId)).toEqual(['missing']);
  });

  it("ranks by counted links, distinct people, citations, distinct items, owner level and recency", async () => {
    await doc('plain', 'personal', { updated_at: ago(100) });
    await doc('recent');
    await doc('owner', 'personal', { attention_by: 'owner', updated_at: ago(100) });
    await doc('valued', 'personal', { attention_by: 'owner', meta: JSON.stringify({ documentId: 'DocToken12345', wikiNodeToken: 'WikiToken12345' }) });
    for (const [mid, sender, kind] of [['m1', 'p1', 'user'], ['m2', 'p1', 'user'], ['m3', 'p2', 'user'], ['m4', 'bot', 'app']]) {
      await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,create_ms) values(?,'chat',?,?,1)", mid, sender, kind);
      await run(app.db, "insert into lark_doc_links values('DocToken12345',?,'chat'),('WikiToken12345',?,'chat')", mid, mid);
    }
    await run(app.db, "insert into source_cites values('valued','msg:a','answer',?),('valued','msg:b','answer',?)", at(), at());
    await item('i1', ['src:valued#L1', 'src:valued#L2']); await item('i2', []);
    for (const id of ['i1', 'i2']) await run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'source','valued',?)", id, at());
    const ranked = await personal.uncovered(20);
    expect(ranked.map((r) => r.sourceId)).toEqual(['valued', 'owner', 'recent', 'plain']);
    expect(ranked[0]).toMatchObject({ posts: 4, people: 2, cites: (await citeCounts(app, ['valued'])).get('valued'), items: 2, ownerSet: true, recent: true, score: 23 });
    expect(await personal.uncovered(1)).toHaveLength(1);
  });

  it("补写跳过零分材料，冷却后只重排改过的那份", async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      await doc("zero", "personal", { updated_at: ago(100) });
      await doc("changed"); await doc("same");
      const plan = async () => (await runCoverage(app, { nightly: true })).flatMap(r => r.sourceIds);
      expect(await plan()).toEqual(["changed", "same"]);
      vi.setSystemTime(start + 31 * 86400_000);
      expect(await plan()).toEqual([]);
      await run(app.db, "update sources set updated_at = ? where id = 'changed'", at());
      expect(await plan()).toEqual(["changed"]);
    } finally { vi.useRealTimers(); }
  });

  it("does not retry within 30 days, retries later, and drops a now-cited original", async () => {
    await doc('yesterday'); await doc('old'); await doc('now-covered');
    await attempt('yesterday', 1); await attempt('old', 31); await attempt('now-covered', 31);
    await run(app.db, "insert into page_cites(page_id,source_id) values('p','now-covered')");
    expect((await personal.uncovered(20)).map((r) => r.sourceId)).toEqual(['old']);
    expect(await personal.totals()).toEqual({ total: 3, covered: 1 });
    expect(pullTables.some((t) => t.name === 'wiki_coverage_tries')).toBe(true);
  });

  it("uses a fixed number of set queries without reading candidate text, runs or chunks", async () => {
    for (let i = 0; i < 50; i++) await doc(`doc-${i}`, 'personal', { meta: JSON.stringify({ documentId: `TokenNumber${i}` }) });
    const many = vi.spyOn(queries, "all"), other = vi.spyOn(queries, "one");
    await personal.totals();
    await personal.uncovered(20);
    const sql = [...many.mock.calls, ...other.mock.calls].filter(([db]) => db === app.db).map(([, sql]) => sql);
    expect(sql).toHaveLength(6);
    expect(sql.join('\n')).not.toMatch(/\b(?:text|runs|chunks)\b/);
    const linkQuery = sql.find((q) => q.includes('join lark_doc_links'))!;
    many.mockRestore(); other.mockRestore();
    const plan = await queryPlan(app.db, linkQuery, [JSON.stringify([{ id: 'doc-0', token: 'TokenNumber0' }])]);
    if (plan.sqlite !== null) {
      expect(plan.sqlite).toMatch(/SEARCH l USING.*INDEX/);
      expect(plan.sqlite).toMatch(/SEARCH m USING.*INDEX/);
    } else {
      // Both joined tables are read by index condition, neither whole.
      if (plan.mysql) {
        for (const alias of ["l", "m"]) expect(plan.mysql.some(r => r.table === alias && r.possible_keys)).toBe(true);
        return;
      }
      expect(plan.postgres).not.toMatch(/Seq Scan on (?!json)\w+ (l|m)\b/);
      expect(plan.postgres.match(/Index Cond: /g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    }
  });

  it("enforces the nightly and per-space caps and takes the globally highest scores", async () => {
    await createSpace(app, { id: 'a', name: '项目 A' }); await createSpace(app, { id: 'b', name: '项目 B' });
    for (const [id, space] of [['a1','a'], ['a2','a'], ['a3','a'], ['b1','b'], ['p1','personal']]) {
      await doc(id, space);
      if (space === 'a') await run(app.db, "insert into source_cites values(?, 'answer','answer',?)", id, at());
    }
    const spy = vi.spyOn(generation, 'generateWiki');
    const made = await runCoverage(app, { nightly: true });
    expect(made.flatMap((r) => r.sourceIds)).toHaveLength(3);
    expect(made.find((r) => r.spaceId === 'a')?.sourceIds).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(made.length);
    expect(await all(app.db, "select * from wiki_coverage_tries")).toHaveLength(3);
  });

  it("skips autoOrganize=false and code spaces at night; explicit manual runs still work in an opted-out space", async () => {
    await createSpace(app, { id: 'off', name: '项目 A' }); await createSpace(app, { id: 'repo', name: '仓库 A', kind: 'repo' });
    await createSpace(app, { id: "manual", name: "项目 B" });
    await updateSpace(app, "manual", { settings: { wikiAutoWrite: false, autoOrganize: true } });
    await doc("manual-doc", "manual");
    await run(app.db, "update spaces set settings = '{\"autoOrganize\":false}' where id='off'");
    await doc('off-doc', 'off'); await doc('code-doc', 'repo'); await doc('allowed');
    expect((await runCoverage(app, { nightly: true })).flatMap((r) => r.sourceIds)).toEqual(['allowed']);
    expect((await runCoverage(app, { userId: "owner", spaceId: 'off' }))[0].sourceIds).toEqual(['off-doc']);
    expect((await runCoverage(app, { userId: "owner", spaceId: "manual" }))[0].sourceIds).toEqual(["manual-doc"]);
    await expect(() => runCoverage(app, { userId: "owner", spaceId: 'repo' })).rejects.toThrow('代码空间');
  });

  it("zero disables nightly work, while a manual run keeps the per-space cap and retry rule", async () => {
    for (const id of ['a','b','c']) await doc(id);
    app.config.wiki.coverage.nightly = 0;
    expect(await runCoverage(app, { nightly: true })).toEqual([]);
    expect((await runCoverage(app, { userId: "owner", spaceId: 'personal' }))[0].sourceIds).toHaveLength(2);
    expect(await personal.uncovered(20)).toHaveLength(1);
    app.config.wiki.coverage.perSpace = 0;
    expect(await runCoverage(app, { userId: "owner", spaceId: 'personal' })).toEqual([]);
  });

  it("关掉自动写 Wiki 后夜里不补写，手动的照写", async () => {
    await doc('a');
    app.config.wiki.autoWrite = false;
    expect(await runCoverage(app, { nightly: true })).toEqual([]);
    expect((await runCoverage(app, { userId: "owner", spaceId: 'personal' }))[0].sourceIds).toEqual(['a']);
  });

  it("the real nightly schedule calls the generation entry with selected source ids, without starting writing", async () => {
    await doc('night-doc');
    const spy = vi.spyOn(generation, 'generateWiki');
    await ensureDefaultSchedules(app);
    expect((await listSchedules(app)).find((s) => s.id === 'wiki-coverage')).toMatchObject({ cron: '10 4 * * *', enabled: true });
    await triggerSchedule(app, 'wiki-coverage');
    expect(spy).toHaveBeenCalledWith(app, expect.objectContaining({ spaceId: 'personal', sourceIds: ['night-doc'], autoWrite: true }));
    const planned = await spy.mock.results[0].value;
    expect(planned).toMatchObject({ kind: 'wiki-plan', status: 'queued', input: { sourceIds: ['night-doc'] } });
    expect(planned.input.focus).toContain('src:night-doc');
  });

  it("夜间补写按各空间主人排队，跳过停用账号，执行前复查空间是否已转交", async () => {
    const member = await createUser(app, { id: "editor", name: "小林" });
    const paused = await createUser(app, { id: "paused", name: "小安" });
    const own = personalSpaceId(member.id);
    await doc("member-doc", own);
    await doc("paused-doc", personalSpaceId(paused.id));
    await doc("host-doc");
    await updateUser(app, paused.id, { disabled: true });
    app.config.members.ownerSeesPersonal = false;
    await ensureDefaultSchedules(app);
    await triggerSchedule(app, "wiki-coverage");
    const queued = await all<{ id: string; space_id: string }>(app.db, "select id, space_id from runs where kind = 'wiki-plan'");
    expect(queued.map(r => r.space_id).sort()).toEqual(["personal", own].sort());
    const plan = await getRun(app, queued.find(r => r.space_id === own)!.id);
    expect(await runUser(app, plan.id)).toBe(member.id);
    expect(plan.input.sourceIds).toEqual(["member-doc"]);
    const totals = await runPeerCommand(app, "wiki-coverage", {});
    expect(totals).toEqual([expect.objectContaining({ spaceId: "personal", total: 1 })]);
    await run(app.db, "update spaces set owner_id = 'owner' where id = ?", own);
    await expect(__testHandlers.get(plan.kind)!({ app, run: plan, signal: new AbortController().signal, event() {}, output() {} })).rejects.toThrow(/空间的主人/);
  });

  it("成员手动补写只计入自己能看的文档，旧的飞书授权和受限材料都不占名额", async () => {
    const userId = (await createUser(app, { id: "writer", name: "小林" })).id;
    const spaceId = "project";
    await createSpace(app, { id: spaceId, name: "项目" });
    await addMember(app, spaceId, userId, "editor");
    await doc("ordinary", spaceId);
    await doc("restricted-doc", spaceId);
    await doc("expired-doc", spaceId, { meta: JSON.stringify({ documentId: "expired" }) });
    await doc("public-doc", spaceId, { meta: JSON.stringify({ documentId: "open" }) });
    await run(app.db, "insert into lark_doc_public(token, obj_type, open, checked_at, ok) values(?, 'docx', 1, ?, 1)", "open", at());
    await run(app.db, "update sources set visibility='restricted' where id='restricted-doc'");
    await run(app.db, "update sources set visibility='lark-access' where id in ('expired-doc','public-doc')");
    await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,1,?)", "expired-doc", userId, ago(2));
    const view = (await coverageFor(app, spaceId, userId))!;
    expect(await view.totals()).toEqual({ total: 1, covered: 0 });
    expect((await view.uncovered(20)).map(d => d.sourceId)).toEqual(["ordinary"]);
    const [made] = await runCoverage(app, { spaceId, userId });
    expect(made.sourceIds).toEqual(["ordinary"]);
    expect(await runUser(app, made.generationId)).toBe(userId);
    expect((await getRun(app, made.generationId)).input.auto).toBeUndefined();
    await run(app.db, "update source_access set checked_at=? where source_id=? and user_id=?", at(), "expired-doc", userId);
    expect((await (await coverageFor(app, spaceId, userId))!.uncovered(1))[0].sourceId).toBe("expired-doc");
    await linkIdentity(app, userId, "lark", "ou_writer");
    expect((await (await coverageFor(app, spaceId, userId))!.uncovered(3)).map(d => d.sourceId).sort()).toEqual(["expired-doc", "public-doc"]);
  });

  it("validates source ids in the generation entry and exposes read-only peer totals", async () => {
    await doc('a');
    await expect(() => generation.generateWiki(app, { userId: "owner", spaceId: 'personal', sourceIds: ['missing'] })).rejects.toThrow('所选材料');
    expect(await runPeerCommand(app, 'wiki-coverage', {})).toEqual([expect.objectContaining({ spaceId: 'personal', covered: 0, total: 1 })]);
  });
});
