import { seqMap } from "../../../src/core/seq.ts";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { all, dbBackend, exec, one, run, sqliteAll } from "../../../src/core/db.ts";
import { PostgresDriver } from "../../../src/kernel/db/sql-driver/index.ts";
import { refreshCompat } from "../../../src/kernel/db/sql-driver/schema.ts";
import { sqliteTestApp, testApp } from "../../helpers.ts";
import { postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";
import { pgMode, sharedPostgres } from "../../postgres-test-db.ts";
import { mysqlMode } from "../../test-database.ts";

/**
 * PostgreSQL uses an expression index only for a query whose expression is the index's own, after both
 * went through the planner. The baseline's JSON expression indexes are translated by the same translation
 * layer as the queries (scripts/sql-pg-schema.ts), so `json_extract(input,'$.itemId')` becomes the same
 * `omem_compat.json_extract(…)` on both sides and both are inlined alike. This guard keeps it that way:
 * every index of the baseline over a JSON expression has a query here, taken from the product code, that
 * PostgreSQL can serve with a condition on that index. A new JSON index without a query here fails.
 */
const root = new URL("../../..", import.meta.url);
const baseline = readFileSync(new URL("schema/postgres/baseline.sql", root), "utf8");
const jsonIndexes = [...baseline.matchAll(/^-- index: (\S+)\n([\s\S]*?);\n/gm)]
  .filter(([, , sql]) => /omem_compat\.json_/.test(sql)).map(([, name, sql]) => ({ name, sql }));

type Probe = {
  /** Where the query comes from: the file must still contain each JSON path the query reads. */
  from: string;
  /** Its first column is never a JSON value: the driver would read EXPLAIN's text as one. */
  sql: string;
  params: unknown[];
  /** Other indexes the statement needs kept (an OR over two indexes); the probed index is always kept. */
  with?: string[];
  /**
   * A partial index read whole: its JSON condition picks the rows and the query has no condition on its
   * columns (it only wants the order, or every row). The plan must read it at all, not with a condition.
   */
  whole?: true;
};

const probes: Record<string, Probe> = {
  runs_agent_work: { from: "src/kernel/agent/session/session-cleanup.ts",
    sql: "select max(coalesce(finished_at, created_at)) at from runs where json_extract(input, '$.agentWorkId') = ?", params: ["w1"] },
  asks_browser_pending: { from: "src/adapters/remote/bridge/browser-bridge-gate.ts",
    sql: "select id from asks where status='pending' and json_type(context,'$.browser')='object' and json_extract(context,'$.browser.browserId')=? order by created_at", params: ["b1"] },
  asks_egress_pending: { from: "src/kernel/agent/egress/egress-run.ts", whole: true,
    sql: `select id as askId, run_id as runId,
      json_extract(context,'$.command') as target,created_at as at from asks indexed by asks_egress_pending where status='pending'
      and json_type(context,'$.egressFallback') is not null order by created_at desc limit 64`, params: [] },
  ai_choice_at: { from: "src/kernel/agent/prompt/ai-policy.ts",
    sql: `select r.kind, json_extract(e.data,'$.choice.class') classId, count(*) count
    from run_events e join runs r on r.id=e.run_id
    where e.type='status' and json_type(e.data,'$.choice')='object' and e.at>=?
    group by 1,2`, params: ["2026-12-01"], with: ["runs_pkey"] },
  progress_tokens: { from: "src/context/work/peer-work.ts",
    sql: `select seq,json_extract(data,'$.input') input,json_extract(data,'$.output') output,json_extract(data,'$.cached') cached
    from run_events where run_id=? and type='usage' and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer' order by seq desc limit 1`, params: ["r1"] },
  // settings is jsonb: the condition reads its compact text, in the index as in the query.
  spaces_with_skills: { from: "src/kernel/agent/prompt/specs.ts", whole: true,
    sql: `select id, settings from spaces where instr(settings, '"skills"') > 0`, params: [] },
  spaces_with_mock_sites: { from: "src/loops/mocks/sites.ts", whole: true,
    sql: `select s.id space, rule.value->>'repo' repo
         from spaces s indexed by spaces_with_mock_sites, json_each(s.settings,'$.sites') rule
         where json_type(s.settings,'$.sites')='array' and s.kind!='worktree'`, params: [] },
  supervised_pending_asks: { from: "src/loops/supervise/supervisor.ts",
    sql: "select count(*) from asks where status='pending' and json_extract(context,'$.supervisorTaskId')=?", params: ["t1"] },
  asks_operation_expiry: { from: "src/kernel/agent/commands/command-gate.ts",
    sql: "select id from asks where status = 'pending' and json_extract(context, '$.handler') = 'command-gate' and json_extract(context, '$.expiresAt') < ?", params: ["2026-12-09T00:00:00.000Z"] },
  asks_operation_run: { from: "src/kernel/agent/commands/command-gate.ts",
    sql: `select 1 from asks where json_extract(context,'$.runKey') = ? and
      json_extract(context,'$.scope') = 'run' and status='answered' and approved=1 and json_extract(context,'$.grantUntil') > ?
      and exists(select 1 from runs where id=? and status='running') limit 1`, params: ["k", "2026-12-09T00:00:00.000Z", "r1"] },
  asks_operation_target: { from: "src/kernel/agent/commands/command-gate.ts",
    sql: `select id from asks where json_extract(context,'$.key')=? and json_extract(context,'$.chain')=?
      and status='answered' and approved=1 and coalesce(json_extract(context,'$.scope'),'once')='once'
      and json_extract(context,'$.grantUntil') > ? order by answered_at desc limit 1`, params: ["k", "c", "2026-12-09T00:00:00.000Z"] },
  asks_deferred: { from: "src/adapters/channels/lark/cards/lark-asks.ts",
    sql: `select id from asks where status='pending'
    and json_extract(context,'$.deferredUntil') <= ? order by json_extract(context,'$.deferredUntil') limit 100`, params: ["2026-12-09T00:00:00.000Z"] },
  card_ask_id: { from: "src/adapters/channels/lark/cards/lark-asks.ts",
    sql: "select id, message_id, bot, payload from card_interactions where purpose = 'ask' and status = 'open' and message_id is not null and chat_id = ? and json_extract(payload, '$.askId') = ? order by created_at desc limit 1", params: ["oc_1", "a1"] },
  progress_thread_item: { from: "src/context/items/changes/deadline-check.ts",
    sql: "select id from conversations where json_extract(settings,'$.itemId')=? and status='active'", params: ["i1"] },
  flow_runner_deadlines: { from: "src/loops/flows/engine.ts",
    sql: `select s.item_id from item_stages s join item_flows f on f.item_id=s.item_id where state='doing' and f.ended_at is null
        and json_extract(control,'$.runnerDeadline') <= ? and json_extract(control,'$.reported') is not 1
        order by json_extract(control,'$.runnerDeadline') limit 32`, params: ["1765238400000"] },
  notifications_pushed_at: { from: "src/kernel/modules/plugins/services/notifier.ts",
    sql: "select id,json_extract(context,'$.pushed.at') at from notifications where user_id=? and json_extract(context,'$.pushed.channel')=? order by json_extract(context,'$.pushed.at') desc limit 1", params: ["owner", "lark"] },
  notifications_lark_message: { from: "src/kernel/asks/notify-read.ts",
    sql: "select id from notifications where json_extract(context, '$.pushed.messageId') = ? or json_extract(context, '$.larkMessageId') = ?", params: ["m1", "m1"], with: ["notifications_pushed_message"] },
  notifications_pushed_message: { from: "src/kernel/asks/notify-read.ts",
    sql: "select id from notifications where json_extract(context, '$.pushed.messageId') = ? or json_extract(context, '$.larkMessageId') = ?", params: ["m1", "m1"], with: ["notifications_lark_message"] },
  notifications_run: { from: "src/kernel/asks/decision-log.ts",
    sql: "select outcome,context from notifications where json_extract(context, '$.runId') = ? and user_id = 'owner'", params: ["r1"] },
  notifications_outcome_pending: { from: "src/kernel/asks/notify-outcome.ts",
    sql: `select id, at, read_at, context from notifications indexed by notifications_outcome_pending
    where outcome is null and at < ? and user_id = 'owner'
      and coalesce(json_extract(context, '$.urgency'), '') != 'silent'
      and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null
    order by at limit ?`, params: ["2026-12-09T00:00:00.000Z", 300] },
  review_thread_object: { from: "src/loops/coding/review/review-sync.ts",
    sql: `select f.id from review_findings f where json_extract(f.external,'$.delivery')='published' and json_extract(f.external,'$.state') in ('open','replied')
      and json_extract(f.external,'$.object')=? order by coalesce(json_extract(f.external,'$.checkedAt'),''),f.id limit 20`, params: ["o1"] },
  review_thread_due: { from: "src/loops/coding/review/review-sync.ts",
    sql: `select f.id from review_findings f where json_extract(f.external,'$.delivery')='published' and json_extract(f.external,'$.state') in ('open','replied')
      and coalesce(json_extract(f.external,'$.checkedAt'),'')<? order by coalesce(json_extract(f.external,'$.checkedAt'),''),f.id limit 20`, params: ["2026-12-09T00:00:00.000Z"] },
  // These two join the run ids of a JSON list; on a test table PostgreSQL may read the small partial index
  // whole instead of once per round. The probe is the lookup each round makes, as SQLite runs it.
  progress_code_takeovers: { from: "src/loops/chat/progress.ts",
    sql: "select e.run_id from run_events e where e.run_id=? and e.type='status' and json_extract(e.data,'$.text') glob '这一轮做 T*'", params: ["r1"] },
  progress_review_checks: { from: "src/loops/chat/progress.ts",
    sql: "select 1 as hit from run_events where run_id=? and json_extract(data,'$.phase')='reviewer' and json_extract(data,'$.check')=?", params: ["r1", "c1"] },
  runs_routine: { from: "src/context/items/members/member-routine.ts",
    sql: "select count(*) n from runs where user_id = ? and created_at >= ? and json_extract(input, '$.routine') is not null", params: ["ann", "2026-12-09"] },
  runs_eval_conversation: { from: "src/loops/coding/tasks/code-chain.ts",
    sql: `select id, input from runs where kind = 'ask' and status = 'done' and id != ? and json_extract(input, '$.conversationId') = ?
       and json_extract(input, '$.handoff') is null and finished_at > ? and coalesce(json_extract(output, '$.quiet'), 0) = 0 order by finished_at desc limit 5`, params: ["r0", "c1", "2026-12-09"] },
  guest_run_sender_at: { from: "src/adapters/channels/lark/bot/lark-guest.ts",
    sql: "select id from runs where kind='guest' and created_at>? and json_extract(input,'$.senderId')=? limit ?", params: ["2026-12-09", "ou_1", 10] },
  runs_done_code_verdict: { from: "src/loops/coding/code-auto-follow.ts",
    sql: `select c.id,coalesce(json_extract(c.input,'$.continueFrom'),c.id) from runs c indexed by runs_done_code_verdict
      where c.kind='code' and c.status='done' and json_extract(c.output,'$.verdict') in
        ('awaiting-plan','awaiting-design','awaiting-owner','awaiting-assistant','awaiting-peer','awaiting-peer-code',
         'paused','changes-requested','sync-conflict')`, params: [] },
  supervised_code_rounds: { from: "src/loops/supervise/supervisor-branches.ts",
    sql: "select id from runs where kind='code' and json_extract(input,'$.longTaskId')=? and json_extract(input,'$.continueFrom') is null", params: ["lt1"] },
  peer_work_attempt: { from: "src/context/work/peer-work.ts",
    sql: "select id from runs where kind='peer-work' and json_extract(input,'$.pair')=? and json_extract(input,'$.request.key')=?", params: ["p", "k"] },
  progress_board_item: { from: "src/loops/chat/progress.ts",
    sql: "select id from runs indexed by progress_board_item where json_extract(output,'$.turnContext.item.id')=? and json_extract(output,'$.agentWork.askRunId')=id", params: ["i1"] },
  progress_runs_item: { from: "src/kernel/asks/ask-expiry.ts",
    sql: "select id from runs where json_extract(input, '$.itemId') = ?", params: ["i1"] },
  runs_work_conversation: { from: "src/context/work/agent-work.ts",
    sql: "select output from runs where json_extract(output,'$.agentWork.workConversationId') = ? and json_extract(output,'$.agentWork.askRunId') = id order by created_at desc limit 1", params: ["c1"] },
  runs_insights: { from: "src/loops/insights/pairing.ts",
    sql: "select id,json_extract(output,'$.pairing.double') double_info from runs indexed by runs_insights where created_at>=? and created_at<? and kind='ask'", params: ["2026-12-01", "2026-12-09"] },
  runs_continue_from: { from: "src/kernel/asks/ask-expiry.ts",
    sql: "select id from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?)", params: ["r1", "r1"], with: ["runs_pkey"] },
  runs_restarted_pending: { whole: true, from: "src/kernel/agent/session/session-cleanup.ts",
    sql: `select id, json_extract(input,'$.restarted.sessionId') sid, json_extract(input,'$.restarted.ready') ready, status from runs
       where json_extract(input,'$.restarted.sessionId') is not null and json_extract(input,'$.restarted.used') is null`, params: [] },
  sources_page_url: { from: "src/context/search/browser/browser-context-query.ts",
    sql: `select id, title, kind, space_id, updated_at, visibility, json_extract(meta, '$.pageUrl') address from sources indexed by sources_page_url
        where json_extract(meta, '$.pageUrl') collate nocase >= ? and json_extract(meta, '$.pageUrl') collate nocase < ? and deleted_at is null`, params: ["https://example.com/", "https://example.com0"] },
  sources_wiki_space: { from: "src/context/sources/intake/kb-home.ts",
    sql: "select s.id from sources s where s.kind = 'doc' and s.deleted_at is null and json_extract(s.meta, '$.wikiSpaceId') = ?", params: ["kb1"] },
  sources_wiki_parent: { from: "src/context/sources/intake/homing.ts",
    sql: "select space_id space, count(*) n from sources where json_extract(meta, '$.wikiParentNodeToken') = ? and deleted_at is null and id != ? group by space_id order by n desc limit 8", params: ["p1", "s1"] },
  sources_chat: { from: "src/context/sources/intake/archive.ts",
    sql: "select s.id from sources s where json_extract(s.meta, '$.chatId') = ? and s.id != ? and s.deleted_at is null", params: ["oc_1", "s1"] },
  sources_doc_token: { from: "src/adapters/channels/lark/auth/lark-readers-sync.ts",
    sql: "select s.id from sources s where s.kind = 'doc' and s.deleted_at is null and json_extract(s.meta, '$.documentId') = ?", params: ["token-a"] },
  sources_doc_lookup: { from: "src/context/sources/store.ts",
    sql: `select id, uri, json_extract(meta,'$.token') token, json_extract(meta,'$.documentId') doc_id
          from sources indexed by sources_doc_lookup where space_id=? and kind='doc' and deleted_at is null`, params: ["team"] },
};
/**
 * JSON indexes no product query can use, on either database. The index stays (this does not change SQLite's
 * structure); the reason says why, and the query shows it: once it can use the index, move it to probes.
 */
const unused: Record<string, Probe & { reason: string }> = {
  credential_ask_expiry: { from: "src/kernel/agent/credentials/credential-confirm.ts",
    reason: "部分索引的条件只有 handler='credential-confirm'，到期查询按两种 handler 取，两种库都用不上",
    sql: `select id, json_extract(context,'$.handler') h from asks where status='pending'
    and json_extract(context,'$.handler') in ('credential-confirm','credential-owner-write') and json_extract(context,'$.expiresAt')<=? limit 200`, params: ["2026-12-09T00:00:00.000Z"] },
};

const paths = (sql: string) => [...sql.matchAll(/json_(?:extract|type)\(\s*[\w.]+\s*,\s*('\$[^']*')/g)].map(m => m[1]);
const readsIndex = (plan: string, index: string) => new RegExp(`\\b(using|on) ${index}\\b`).test(plan);

describe("JSON expression indexes of the PostgreSQL baseline", () => {
  it("each has a product query, or a reason why none can use it", () => {
    expect(jsonIndexes.length).toBeGreaterThan(30);
    const names = jsonIndexes.map(i => i.name);
    expect(names.filter(name => !probes[name] && !unused[name]), "缺代表查询的 JSON 表达式索引").toEqual([]);
    expect(Object.keys({ ...probes, ...unused }).filter(name => !names.includes(name)), "代表查询对应的索引已不在基线里").toEqual([]);
    expect(Object.keys(probes).filter(name => unused[name])).toEqual([]);
    for (const [name, probe] of Object.entries({ ...probes, ...unused })) {
      const source = readFileSync(new URL(probe.from, root), "utf8");
      for (const path of paths(probe.sql)) expect(source.includes(path), `${name}：${probe.from} 里已经没有 ${path}`).toBe(true);
    }
  });

  it.skipIf(mysqlMode)("each can serve its query on PostgreSQL", async () => {
    const app = await testApp();
    try {
      if (dbBackend(app.db) !== "postgres") return;
      const failed: string[] = [];
      for (const [name, probe] of Object.entries(probes)) {
        let plan: string;
        try { plan = (await postgresPlan(app.db, probe.sql, probe.params as never, [name, ...probe.with ?? []]))!; }
        catch (error) { failed.push(`${name}: ${(error as Error).message}`); continue; }
        if (!(probe.whole ? readsIndex(plan, name) : usesIndex(plan, name))) failed.push(`${name}:\n${probe.sql}\n${plan}`);
      }
      expect(failed.join("\n\n")).toBe("");
    } finally { app.db.close(); }
  });

  // 探针按 PostgreSQL 基线里的索引名匹配 SQLite 或 PostgreSQL 的计划。
  it.skipIf(mysqlMode)("the unused ones are still unused", async () => {
    const app = await testApp();
    try {
      for (const [name, probe] of Object.entries(unused)) {
        const plan = (await sqlitePlan(app.db, probe.sql, ...probe.params as never[]))?.join("\n") ?? (await postgresPlan(app.db, probe.sql, probe.params as never, [name]))!;
        expect(readsIndex(plan, name), `${name} 已经能用上，挪到 probes：\n${plan}`).toBe(false);
      }
    } finally { app.db.close(); }
  });
});

describe.skipIf(!pgMode)("compat functions of an existing PostgreSQL database", () => {
  it("rebuild the JSON indexes when an upgrade changes a function they are built from", async () => {
    const app = await testApp(), pg = sharedPostgres()!;
    const database = (await one<{ name: string }>(app.db, "select current_database() as name"))!.name;
    const password = process.env.OMEM_POSTGRES_PASSWORD;
    const driver = new PostgresDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!, deadlineMillis: 120000,
      connection: { host: pg.host, ...(pg.port ? { port: pg.port } : {}), user: pg.user, database, connectionTimeoutMillis: 10000, ...(password ? { password } : {}) } });
    // Read through the index only: a sequential scan would compute the expression afresh and hide a stale index.
    const throughIndex = async () => {
      await exec(app.db, "begin");
      try {
        await exec(app.db, "set local enable_seqscan = off");
        expect((await all(app.db, "explain select id from runs where json_extract(input, '$.itemId') = 'item-a'")).map(r => String(Object.values(r)[0])).join("\n")).toMatch(/progress_runs_item/);
        return (await all<{ id: string }>(app.db, "select id from runs where json_extract(input, '$.itemId') = 'item-a'")).map(r => r.id);
      } finally { await exec(app.db, "rollback"); }
    };
    try {
      // An older release's json_scalar: the row's index entry is computed with it.
      await driver.nativeScript("create or replace function omem_compat.json_scalar(value jsonb) returns text language sql immutable strict as $$ select upper(value #>> '{}') $$");
      await run(app.db, "insert into runs(id, kind, created_at, input) values ('r-old', 'ask', '2026-12-09', ?)", JSON.stringify({ itemId: "item-a" }));
      const result = await refreshCompat(driver);
      expect(result.changed).toEqual(["omem_compat.json_scalar(jsonb)"]);
      expect(result.reindexed).toEqual(expect.arrayContaining(["progress_runs_item", "runs_insights", "sources_page_url"]));
      expect(await throughIndex()).toEqual(["r-old"]);
      // Nothing changed the second time: no rebuild.
      expect(await refreshCompat(driver)).toEqual({ changed: [], reindexed: [] });
    } finally { await driver.close(); app.db.close(); }
  });
});

describe("foreign keys of the PostgreSQL baseline", () => {
  it("match SQLite's, with the same columns and actions", async () => {
    const sqlite = await sqliteTestApp(), app = await testApp();
    try {
      const actions: Record<string, string> = { "NO ACTION": "a", RESTRICT: "r", CASCADE: "c", "SET NULL": "n", "SET DEFAULT": "d" };
      const tables = await sqliteAll<{ name: string }>(sqlite.db, "select name from sqlite_schema where type='table' and name not like 'sqlite_%'");
      const primaryKey = async (table: string) => (await sqliteAll<{ name: string; pk: number }>(sqlite.db, `pragma table_info("${table}")`)).filter(c => c.pk).sort((a, b) => a.pk - b.pk).map(c => c.name);
      const expected: string[] = [];
      for (const { name } of tables) {
        const keys = await sqliteAll<{ id: number; seq: number; table: string; from: string; to: string | null; on_update: string; on_delete: string }>(sqlite.db, `pragma foreign_key_list("${name}")`);
        for (const id of new Set(keys.map(k => k.id))) {
          const group = keys.filter(k => k.id === id).sort((a, b) => a.seq - b.seq), { table, on_update, on_delete } = group[0];
          const to = await seqMap(group, async (k, n) => k.to ?? (await primaryKey(table))[n]);
          expected.push(`${name}(${group.map(k => k.from).join(",")}) -> ${table}(${to.join(",")}) on update ${actions[on_update]} on delete ${actions[on_delete]}`);
        }
      }
      expect(expected.length).toBeGreaterThan(50);
      if (dbBackend(app.db) !== "postgres") return;
      const names = (rel: string, keys: string) => `(select string_agg(a.attname, ',' order by k.n) from unnest(${keys}) with ordinality k(attnum, n)
          join pg_attribute a on a.attrelid = ${rel} and a.attnum = k.attnum)`;
      const actual = (await all<{ child: string; columns: string; parent: string; target: string; upd: string; del: string }>(app.db, `select c.conrelid::regclass::text as child,
          ${names("c.conrelid", "c.conkey")} as columns, c.confrelid::regclass::text as parent, ${names("c.confrelid", "c.confkey")} as target,
          c.confupdtype::text as upd, c.confdeltype::text as del
        from pg_constraint c join pg_namespace s on s.oid = c.connamespace where c.contype = 'f' and s.nspname = current_schema()`))
        .map(r => ({ ...r, child: r.child.replaceAll('"', ""), parent: r.parent.replaceAll('"', "") }))
        // Tables only PostgreSQL has (the BM25 text index) have no SQLite side to compare with.
        .filter(r => tables.some(t => t.name === r.child))
        .map(r => `${r.child}(${r.columns}) -> ${r.parent}(${r.target}) on update ${r.upd} on delete ${r.del}`);
      expect(actual.sort()).toEqual(expected.sort());
    } finally { sqlite.db.close(); app.db.close(); }
  });
});
