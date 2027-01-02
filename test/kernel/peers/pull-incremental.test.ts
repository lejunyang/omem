import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { all, one, run, sqliteExec, sqliteOne, sqliteRun, stmt, tx } from "../../../src/core/db.ts";
import { addPeer, invite } from "../../../src/kernel/peers/peers.ts";
import { cleanupFetched, fetchPeer, mergeLibrary } from "../../../src/kernel/peers/pull.ts";
import { readManifest } from "../../../src/kernel/peers/pull-repos.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, sqliteOnly, testApp } from "../../helpers.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { recordFinding } from "../../../src/context/sources/findings.ts";
import { getSource, upsertSource } from "../../../src/context/sources/store.ts";
import { moveSource } from "../../../src/context/sources/intake/archive.ts";
import { mergeSources } from "../../../src/context/sources/links/duplicates.ts";

const pullIt = it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"));

/**
 * A pull's snapshot (pull-snapshot.ts): built table by table without the derived tables, and,
 * from the second pull on, with only the sources and run events changed since the last one.
 */
describe("the snapshot a pull takes", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-snap-server-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-snap-laptop-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "server" } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "laptop" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await b.server.close();
    await a.server.close();
  });
  const A = a.app;
  const B = b.app;
  A.config.token = "owner-server";
  await createSpace(A, { id: "handbook", name: "手册" });
  await createSpace(B, { id: "handbook", name: "手册" });
  const rules = await importText(A, "handbook", { title: "报销制度", text: "# 报销制度\n\n差旅报销在出差结束后 30 天内提交。", kind: "doc" });
  const travel = await importText(A, "handbook", { title: "差旅标准", text: "# 差旅标准\n\n一线城市住宿每晚 600 元。", kind: "doc" });
  await remember(A, { spaceId: "handbook", kind: "fact", content: "报销期限是 30 天", sourceRefs: [`src:${rules.id}#L3`] });
  await recordFinding(A, { kind: "result", summary: "住宿标准没有涨", refs: [`src:${travel.id}#L3`] }, { userId: "owner", runId: null, by: "ingest" });
  // The laptop already holds the same document under an id of its own (captured there earlier).
  const mine = await importText(B, "handbook", { title: "差旅标准", text: "# 差旅标准\n\n一线城市住宿每晚 600 元。", kind: "doc" });
  await run(B.db, "update sources set uri = (select uri from sources where id = ?) where id = ?", mine.id, mine.id);
  const travelUri = (await one<{ uri: string }>(A.db, "select uri from sources where id = ?", travel.id))!.uri;
  await run(B.db, "update sources set uri = ? where id = ?", travelUri, mine.id);
  await addPeer(B, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);

  let takenAt = "";
  let again = "";
  /** What was noted of a material is found by a row of its own (search/rows/), which the laptop makes itself. */
  const noted = () => all<{ text: string; space_id: string; place: string }>(B.db, "select text, space_id, place from search_rows where kind = 'findings'");

  pullIt("is built without the search chunks and code outline, and is otherwise the whole library", async () => {
    expect((await one<{ n: number }>(A.db, "select count(*) n from chunks"))!.n).toBeGreaterThan(0);
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true } });
    try {
      const snap = fetched.database!.db;
      const count = async (t: string) => (await one<{ n: number }>(snap, `select count(*) n from ${t}`))!.n;
      expect(await count("chunks")).toBe(0);
      expect(await count("sources")).toBe((await one<{ n: number }>(A.db, "select count(*) n from sources"))!.n);
      expect(await count("memories")).toBe(1);
      // Kept to the device: tokens, key-value state. The schema version travels.
      expect(await count("api_tokens")).toBe(0);
      expect(await sqliteOne(snap, "pragma user_version")).toEqual(await sqliteOne(A.db, "pragma user_version"));
      // What a search looks through comes empty: the merge indexes what it takes.
      expect((await one<{ n: number }>(A.db, "select count(*) n from search_rows"))!.n).toBeGreaterThan(0);
      expect(await count("search_rows")).toBe(0);
      expect(await count("rows_fts_docsize")).toBe(0);
      expect(await count("chunks_fts_docsize")).toBe(0);
      const manifest = readManifest(fetched)!;
      expect(manifest.since).toBeNull();
      takenAt = manifest.takenAt!;
      expect(Date.parse(takenAt)).toBeGreaterThan(0);
      const r = await mergeLibrary(B, fetched);
      expect(r.sources).toMatchObject({ added: 1 });
    } finally {
      cleanupFetched(fetched);
    }
    // The laptop's own copy of the travel document took the server's place; its search index was rebuilt here.
    expect((await all<{ title: string }>(B.db, "select title from sources where space_id = 'handbook' and deleted_at is null order by title")).map((s) => s.title)).toEqual(["差旅标准", "报销制度"]);
    expect((await one<{ n: number }>(B.db, "select count(*) n from chunks where source_id = ?", rules.id))!.n).toBeGreaterThan(0);
    // By its own id of the document, too.
    expect(await noted()).toEqual([{ text: "住宿标准没有涨", space_id: "handbook", place: JSON.stringify({ source: mine.id, from: 3, to: 3 }) }]);
  }, 60_000);

  pullIt("from then on carries only what changed, and still maps the ids of what it left out", async () => {
    await new Promise((r) => setTimeout(r, 20));
    // On the server since the first pull: one document changed, one new, an item citing an unchanged one.
    await upsertSource(A, { spaceId: "handbook", kind: "doc", uri: (await one<{ uri: string }>(A.db, "select uri from sources where id = ?", rules.id))!.uri, title: "报销制度", text: "# 报销制度\n\n差旅报销在出差结束后 45 天内提交。" });
    const fresh = await importText(A, "handbook", { title: "加班餐标准", text: "# 加班餐标准\n\n每餐 40 元。", kind: "doc" });
    const item = await upsertItem(A, undefined, { spaceId: "handbook", kind: "todo", title: "核对住宿标准", sourceRefs: [`src:${travel.id}#L3`] });
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, since: takenAt } });
    try {
      const snap = fetched.database!.db;
      expect((await all<{ title: string }>(snap, "select title from sources order by title")).map((s) => s.title)).toEqual(["加班餐标准", "报销制度"]);
      expect((await all<{ id: string }>(snap, "select id from pull_source_keys")).map((s) => s.id)).toContain(travel.id);
      expect(readManifest(fetched)!.since).toBe(new Date(takenAt).toISOString());
      const r = await mergeLibrary(B, fetched);
      expect(r.sources).toMatchObject({ added: 1, updated: 1 });
      again = readManifest(fetched)!.takenAt!;
    } finally {
      cleanupFetched(fetched);
    }
    expect((await getSource(B, fresh.id)).title).toBe("加班餐标准");
    expect((await one<{ text: string }>(B.db, "select text from sources where id = ?", rules.id))!.text).toContain("45 天");
    // The item cites the travel document, which did not travel this time: its citation is the laptop's id of it.
    expect(JSON.parse((await one<{ source_refs: string }>(B.db, "select source_refs from items where id = ?", item.id))!.source_refs)).toEqual([`src:${mine.id}#L3`]);
  }, 60_000);

  pullIt("rewrites what refers to sources in a table of thousands of rows, read a few thousand at a time", async () => {
    // Two weeks of run events did not fit in memory in one piece: the merge reads them in pages.
    const patrol = await createRun(A, { userId: "owner", kind: "heartbeat", title: "巡检" });
    const add = stmt(A.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)");
    await tx(A.db, async () => {
      for (let i = 0; i < 4500; i++) await add.run(patrol.id, 1000 + i, new Date().toISOString(), "tool", JSON.stringify({ name: "read_source", ref: `src:${travel.id}#L3` }));
    });
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, since: again } });
    try {
      await mergeLibrary(B, fetched);
    } finally {
      cleanupFetched(fetched);
    }
    const got = await all<{ data: string }>(B.db, "select data from run_events where run_id = ? and seq >= 1000", patrol.id);
    expect(got).toHaveLength(4500);
    // Every one cites the travel document by the laptop's id of it.
    expect(got.filter((e) => JSON.parse(e.data).ref !== `src:${mine.id}#L3`)).toEqual([]);
  }, 120_000);

  pullIt("follows a source the other side has moved to another space, unless it was moved here later", async () => {
    await new Promise((r) => setTimeout(r, 20));
    await createSpace(A, { id: "finance", name: "财务" });
    // Moving changes neither the text nor the time of a document: the next snapshot leaves all three out.
    await moveSource(A, rules.id, "finance", "制度归财务");
    await moveSource(A, travel.id, "finance", "制度归财务");
    const meals = (await one<{ id: string }>(A.db, "select id from sources where title = '加班餐标准'"))!.id;
    await moveSource(A, meals, "finance", "制度归财务");
    await new Promise((r) => setTimeout(r, 20));
    // The laptop has since put the meal standard somewhere itself.
    await moveSource(B, meals, "personal", "我自己在看");
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, since: again } });
    try {
      const snap = fetched.database!.db;
      expect((await one<{ n: number }>(snap, "select count(*) n from sources"))!.n).toBe(0);
      await mergeLibrary(B, fetched);
    } finally {
      cleanupFetched(fetched);
    }
    const place = async (id: string) => (await one<{ space_id: string }>(B.db, "select space_id from sources where id = ?", id))!.space_id;
    // Taken with the server's id by the first pull; and the laptop's own copy, found where it used to be.
    expect(await place(rules.id)).toBe("finance");
    expect(await place(mine.id)).toBe("finance");
    expect(await all<{ space_id: string }>(B.db, "select distinct space_id from chunks where source_id in (?, ?)", rules.id, mine.id)).toEqual([{ space_id: "finance" }]);
    expect((await noted()).map((r) => r.space_id)).toEqual(["finance"]);
    expect((await one<{ n: number }>(B.db, "select count(*) n from sources where uri = (select uri from sources where id = ?) and deleted_at is null", mine.id))!.n).toBe(1);
    expect(await place(meals)).toBe("personal");
    // Pulled again, whole this time: nothing moves back or twice.
    const whole = await fetchPeer(B, "server", { selection: { parts: [], strip: true } });
    try { await mergeLibrary(B, whole); } finally { cleanupFetched(whole); }
    expect([await place(rules.id), await place(mine.id), await place(meals)]).toEqual(["finance", "finance", "personal"]);
  }, 60_000);

  pullIt("follows a copy the other side has merged into another source: what hung on it is not taken twice", async () => {
    await new Promise((r) => setTimeout(r, 20));
    // A second copy of the rules, read by a digest job; the laptop has both after a pull.
    const copy = await importText(A, "finance", { title: "报销制度（旧链接）", text: "# 报销制度\n\n差旅报销在出差结束后 45 天内提交。", kind: "doc" });
    await run(A.db, "insert into digest_jobs(id, space_id, mode, body, created_at, updated_at) values('dj1', 'finance', 'grade', '{}', '2026-01-01', '2026-01-01')");
    await run(A.db, "insert into digest_done(job_id, source_id, hash, at) values('dj1', ?, 'h', '2026-01-02')", copy.id);
    let since = "";
    const first = await fetchPeer(B, "server", { selection: { parts: [], strip: true } });
    try {
      since = readManifest(first)!.takenAt!;
      await mergeLibrary(B, first);
    } finally {
      cleanupFetched(first);
    }
    expect(await all<{ source_id: string }>(B.db, "select source_id from digest_done where job_id = 'dj1'")).toEqual([{ source_id: copy.id }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(await mergeSources(A, copy.id, rules.id, "same-doc")).toBeTruthy();
    expect(await all<{ source_id: string }>(A.db, "select source_id from digest_done where job_id = 'dj1'")).toEqual([{ source_id: rules.id }]);
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, since } });
    try {
      await mergeLibrary(B, fetched);
    } finally {
      cleanupFetched(fetched);
    }
    // The one row, now on the kept source; the copy is an alias of it and gone from the listing.
    expect(await all<{ source_id: string }>(B.db, "select source_id from digest_done where job_id = 'dj1'")).toEqual([{ source_id: rules.id }]);
    expect((await one<{ source_id: string }>(B.db, "select source_id from source_aliases where alias_id = ?", copy.id))?.source_id).toBe(rules.id);
    expect((await one<{ deleted_at: string | null }>(B.db, "select deleted_at from sources where id = ?", copy.id))!.deleted_at).toBeTruthy();
  }, 60_000);

  pullIt("looks a row's sync key up by its index, not by reading the whole table for every row", async () => {
    const { knownBySyncKey } = await import("../../../src/kernel/peers/pull.ts");
    // The tables whose rows carry a sync key and are large on a real library.
    for (const table of ["lark_messages", "source_routes", "memory_recalls"]) {
      const plan = (await all<{ detail: string }>(B.db, `explain query plan select 1 from ${table} x where 1${knownBySyncKey(table)}`)).map((p) => p.detail);
      expect(plan.some((p) => /^SEARCH k USING .*INDEX/.test(p)), `${table}: ${plan.join(" | ")}`).toBe(true);
      expect(plan.some((p) => /^SCAN k/.test(p)), `${table}: ${plan.join(" | ")}`).toBe(false);
    }
  });

  pullIt("keeps apart a source the other side moved away and a new one that came to the place it left", async () => {
    const duty = await importText(A, "handbook", { title: "值班表", text: "# 值班表\n\n周一小王，周二小林。", kind: "doc" });
    const first = await fetchPeer(B, "server", { selection: { parts: [], strip: true } });
    let taken = "";
    try {
      taken = readManifest(first)!.takenAt!;
      await mergeLibrary(B, first);
    } finally {
      cleanupFetched(first);
    }
    expect((await getSource(B, duty.id)).spaceId).toBe("handbook");
    await new Promise((r) => setTimeout(r, 20));
    // The server files the old one elsewhere, and a new document is captured at the same address.
    await createSpace(A, { id: "ops", name: "运维" });
    await moveSource(A, duty.id, "ops", "旧表归运维");
    await sqliteRun(A.db, "create temp table fresh_duty as select * from sources where id = ?", duty.id);
    await run(A.db, "update temp.fresh_duty set id = 's0newdutyroster000001', space_id = 'handbook', title = '值班表（新）', text = '# 值班表（新）', updated_at = ?", new Date().toISOString());
    await sqliteExec(A.db, "insert into sources select * from temp.fresh_duty; drop table temp.fresh_duty");
    // One row per source in this table: taken for one source, the two collided.
    for (const id of [duty.id, "s0newdutyroster000001"]) await run(A.db, "insert into source_routes(source_id, origin_space, mode, reason) values(?, 'handbook', 'manual', '测试') on conflict(source_id) do nothing", id);
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, since: taken } });
    try {
      await mergeLibrary(B, fetched);
    } finally {
      cleanupFetched(fetched);
    }
    expect(await all<{ id: string; space_id: string }>(B.db, "select id, space_id from sources where id in (?, 's0newdutyroster000001') and deleted_at is null order by title", duty.id)).toEqual([{ id: duty.id, space_id: "ops" }, { id: "s0newdutyroster000001", space_id: "handbook" }]);
    expect((await all<{ source_id: string }>(B.db, "select source_id from source_routes where source_id in (?, 's0newdutyroster000001') order by source_id", duty.id)).map((r) => r.source_id).sort()).toEqual([duty.id, "s0newdutyroster000001"].sort());
  }, 60_000);

  pullIt("does not take a copy the other side merged away and purged for the one captured again at its address", async () => {
    const kept = await importText(A, "handbook", { title: "门禁说明", text: "# 门禁说明\n\n工牌刷卡进门。", kind: "doc" });
    const stray = await importText(A, "handbook", { title: "门禁说明（旧链接）", text: "# 门禁说明\n\n工牌刷卡进门，访客登记。", kind: "doc" });
    const first = await fetchPeer(B, "server", { selection: { parts: [], strip: true } });
    let taken = "";
    try {
      taken = readManifest(first)!.takenAt!;
      await mergeLibrary(B, first);
    } finally {
      cleanupFetched(first);
    }
    expect((await getSource(B, stray.id)).deletedAt ?? null).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    // The server merges the stray copy away and later purges its row; the same address is captured
    // again under a new id, and merged away the same way.
    const uri = (await one<{ uri: string }>(A.db, "select uri from sources where id = ?", stray.id))!.uri;
    expect(await mergeSources(A, stray.id, kept.id, "same-doc")).toBeTruthy();
    await run(A.db, "delete from sources where id = ?", stray.id);
    const again = await importText(A, "handbook", { title: "门禁说明（又一次）", text: "# 门禁说明\n\n工牌刷卡进门，访客登记。", kind: "doc" });
    await run(A.db, "update sources set uri = ? where id = ?", uri, again.id);
    expect(await mergeSources(A, again.id, kept.id, "same-doc")).toBeTruthy();
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, since: taken } });
    try {
      await mergeLibrary(B, fetched);
    } finally {
      cleanupFetched(fetched);
    }
    // Both are aliases of the kept one; the stray copy here is a tombstone like the server's was.
    expect(await all<{ alias_id: string; source_id: string }>(B.db, "select alias_id, source_id from source_aliases where alias_id in (?, ?) order by alias_id", stray.id, again.id))
      .toEqual([stray.id, again.id].sort().map((alias_id) => ({ alias_id, source_id: kept.id })));
    expect((await one<{ deleted_at: string | null }>(B.db, "select deleted_at from sources where id = ?", stray.id))!.deleted_at).toBeTruthy();
    expect((await one<{ n: number }>(B.db, "select count(*) n from chunks where source_id = ?", stray.id))!.n).toBe(0);
  }, 60_000);

  pullIt("a backup's copy also has what stays with the device, whole each time; an ordinary pull does not", async () => {
    const kind = (declaration: string) => run(A.db, "insert into credential_kinds(kind,plugin,declaration) values('demo','sample',?) on conflict(kind) do update set declaration = excluded.declaration", declaration);
    const plan = (app: typeof A, id: string) => run(app.db, `insert into decision_plan_layers(id,task,scope,scope_id,patch,status,"by",by_user,reason,created_at) values(?,?,'global','','{}','active','user','owner','锁题','2026-12-20')`, id, `task-${id}`);
    const question = (app: typeof A, id: string) => run(app.db, "insert into eval_cases(id,space_id,title,question,as_of,added_by,created_at,updated_at) values(?,'handbook','报销期限','报销期限是几天','2026-12-20','owner','2026-12-20','2026-12-20')", id);
    const frozen = (home: string, id: string) => { mkdirSync(join(home, "evals", id), { recursive: true }); writeFileSync(join(home, "evals", id, "case.json"), "{}"); };
    await kind("一"); await plan(A, "server-1"); await question(A, "ec-1"); frozen(homeA, "ec-1");
    await run(A.db, `insert into eval_expectations(id,user_id,case_id,edition,state,run_id,family,body,evidence,spaces,note,created_at)
      values('exp-1','owner','ec-1',1,'reviewed','run','退款','{}','[]','[]','','1')`);
    await run(A.db, "insert into eval_cohorts(id,user_id,name,edition,purpose,revisions,created_at) values('set-1','owner','退款',1,'debug','[]','1')");
    await run(A.db, "insert into eval_retrieval_reports(id,user_id,cohort_id,settings,outcomes,created_at) values('result-1','owner','set-1','{}','[]','1')");
    await plan(B, "laptop-1"); await question(B, "ec-laptop"); frozen(homeB, "ec-laptop");
    const pull = async (into: typeof A, own: boolean) => {
      const said: string[] = [], fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, ...(own ? { own: true } : {}) } });
      try { await mergeLibrary(into, fetched, { own, log: (s) => said.push(s) }); } finally { cleanupFetched(fetched); }
      return said.join("\n");
    };
    const ids = async (app: typeof A, table: string) => (await all<{ id: string }>(app.db, `select id from ${table} order by id`)).map((r) => r.id);
    const knowledge = async (app: typeof A) => [await ids(app, "eval_expectations"), await ids(app, "eval_cohorts"), await ids(app, "eval_retrieval_reports")];
    await pull(B, false);
    expect(await knowledge(B)).toEqual([[], [], []]);
    expect([await ids(B, "decision_plan_layers"), await ids(B, "eval_cases"), readdirSync(join(homeB, "evals"))]).toEqual([["laptop-1"], ["ec-laptop"], ["ec-laptop"]]);
    expect((await one<{ n: number }>(B.db, "select count(*) n from credential_kinds"))!.n).toBe(0);

    const copy = await testApp();
    try {
      expect(await pull(copy, true)).toContain("凭据类型 1、判断方案和检索方式的改动 1、评测题 1");
      expect([await ids(copy, "decision_plan_layers"), await ids(copy, "eval_cases"), readdirSync(join(copy.home, "evals"))]).toEqual([["server-1"], ["ec-1"], ["ec-1"]]);
      expect(await knowledge(copy)).toEqual([["exp-1"], ["set-1"], ["result-1"]]);
      // Changed, added and deleted there since: the copy is the same as the device again.
      await kind("二"); await plan(A, "server-2");
      await run(A.db, "delete from eval_retrieval_reports");
      await run(A.db, "delete from eval_cohorts");
      await run(A.db, "delete from eval_expectations");
      await run(A.db, "delete from eval_cases where id = 'ec-1'");
      rmSync(join(homeA, "evals", "ec-1"), { recursive: true });
      await pull(copy, true);
      expect(await knowledge(copy)).toEqual([[], [], []]);
      expect(await one(copy.db, "select kind, declaration from credential_kinds")).toEqual({ kind: "demo", declaration: "二" });
      expect([await ids(copy, "decision_plan_layers"), await ids(copy, "eval_cases"), readdirSync(join(copy.home, "evals"))]).toEqual([["server-1", "server-2"], [], []]);
      // A device that does not send them yet: what the copy has is kept, and it is said.
      const old = await fetchPeer(B, "server", { selection: { parts: [], strip: true } }), said: string[] = [];
      try { await mergeLibrary(copy, old, { own: true, log: (s) => said.push(s) }); } finally { cleanupFetched(old); }
      expect(said.join("\n")).toContain("先更新对方");
      expect(await ids(copy, "decision_plan_layers")).toEqual(["server-1", "server-2"]);
    } finally { copy.db.close(); }
  }, 60_000);
});
