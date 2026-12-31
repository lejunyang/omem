import { snapshotInto } from "./secure/fixture.ts";
import { seqMap } from "../../../src/core/seq.ts";
import { listLessons, proposeLesson, previousLessonMaterial } from "../../../src/loops/coding/code-lessons.ts";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listOperationFacts, setOperationFact } from "../../../src/kernel/agent/commands/operation-facts.ts";
import { ownRun } from "../../../src/kernel/agent/run/own-run.ts";
import { sandboxSupport } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { launch } from "../../../src/kernel/agent/host/spawn.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { createAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { App } from "../../../src/core/app.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { all, one, run, sqliteExec, sqliteOne } from "../../../src/core/db.ts";
import { git } from "../../../src/core/git.ts";
import { cleanupFetched, fetchRemote, mergeLibrary, overwriteLocal, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { noteHandling, noteVerdict } from "../../../src/kernel/runs/handling.ts";
import { modules } from "../../../src/kernel/modules/host.ts";
import { createSpace, getSpace } from "../../../src/core/spaces.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { appendToSource, upsertSource } from "../../../src/context/sources/store.ts";
import { versionAt, versionUsage } from "../../../src/context/sources/versions.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

async function snapshot(app: App, selection?: Parameters<typeof snapshotInto>[2]): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-snap-test-"));
  await snapshotInto(app, dir, selection);
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), "omem-repo-test-"));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(root, "app.txt"), "base\n");
  writeFileSync(join(root, ".gitignore"), "ignored/\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "initial"]);
  git(root, ["branch", "feature/demo"]);
  return root;
}

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("complete portable pulls", () => {
  it("rejects an empty version-zero snapshot instead of initializing it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-empty-snapshot-"));
    const app = await testApp();
    try {
      writeFileSync(join(dir, "omem.db"), "");
      await expect(() => mergeLibrary(app, dir)).rejects.toThrow(/第 0 版.*dbece9793.*升到 296/);
      await expect(() => overwriteLocal(app.home, dir)).rejects.toThrow(/第 0 版.*dbece9793.*升到 296/);
      expect(readdirSync(dir)).toEqual(["omem.db"]);
      expect(readFileSync(join(dir, "omem.db")).length).toBe(0);
    } finally { app.db.close(); cleanupFetched(dir); }
  });

  it("accounts for every business table explicitly", async () => {
    const app = await testApp();
    // lark_message_lines: a pulled chat keeps its first copy in lark_messages.source_id / line; source_viewers is what this device saw.
    const derived = new Set(["ask_vectors", "page_vectors", "mock_set_sites", "stored_file_refs", "stored_file_backfill", "vector_log", "chunks", "symbols", "code_refs", "pages", "page_rowids", "page_links", "page_cites", "page_aliases", "memory_rowids", "req_rowids", "lark_message_lines", "source_viewers", "source_access"]);
    // Mock previews and pending decisions belong to this device. Accepted sets travel via pullTables.
    // Browser registrations belong to the extension connection on this device.
    const device = new Set(["pair_doubles", "pair_looks", "pair_checks", "pair_notes", "incidents", "search_log", "search_uses", "search_candidates", "search_seen", "browser_watches", "cloud_tool_usage", "egress_runs", "kv", "api_tokens", "lark_cursors", "pull_aliases", "pulled_repositories", "lark_meetings", "lark_meeting_lines", "shares", "source_note_hits", "lark_kb_reads", "lark_kb_pending", "lark_kb_failures", "auth_sessions", "peer_grants", "fed_outbox", "auth_states", "invites", "login_links", "cli_logins", "audit_events", "peer_shares", "change_log", "peer_subscriptions", "peer_aliases", "session_cleanup", "agent_hosts", "remote_recordings", "remote_grants", "lark_doc_subscriptions", "platform_watches", "run_artifacts", "req_tests",
      "credential_kinds", "credential_holds", "credential_onboarding", "credential_access", "credential_run_grants",
      // Local provider keys and reservations: never replay external calls on a pulled device.
      "web_usage", "web_research_tasks", "model_sends", "injection_renders", "injection_uses",
      // What the scripts watched on this device printed (loops/supervise/script-checks.ts), to try a condition on.
      "script_checks",
      // Previews run on this device: what an id was started from and its key links (agents/preview-access.ts).
      "preview_records", "preview_keys",
      // What omem learned from failed commands (agents/command-learning.ts): this device's plugins, logins and repositories.
      "command_trouble_reports", "learned_command_troubles", "command_trouble_proposals", "operation_facts",
      // Card-approved sandbox mounts name paths on this machine's filesystem (agents/sandbox-grants.ts).
      "sandbox_grants",
      // Who agreed to a rule using their identity (rules/run-as.ts): tied to this machine's members and their logins; a pulled copy asks again.
      "rule_run_as",
      // Each person's backend session in a conversation (agents/person-sessions.ts): this device's backends.
      "conversation_sessions",
      // Public holiday cache is refreshed with this device's work-hour settings and network exit.
      "holiday_days", "holiday_fetches",
      // The evaluation set (src/evals): a case stands on the frozen files under evals/ on this device, which a pull does not carry.
      "eval_cases", "eval_runs", "eval_results", "eval_pairs", "eval_expectations", "eval_cohorts", "eval_retrieval_reports", "eval_leads",
      // CI watches of pushed commits (agents/code-ci.ts): this machine's delegations and connections.
      "ci_watches",
      // What was sent back for review after a correction (wiki/distill.ts) and the log of filing this
      // device's work files as process records (sources/work.ts): bookkeeping of this device's runs.
      "distill_rechecks", "work_record_changes", "work_products",
      // What the reviewers and the backlog reader said about each entry (context/shared/batch-results.ts): this device's runs.
      "batch_results",
      "plugin_events", "plugin_deliveries", "plugin_subscriptions", "outlet_deliveries", "plugin_hook_deliveries",
      // The archive recheck queue and the evidence each source was judged with (sources/homing.ts): rebuilt by the nightly check.
      "archive_recheck", "archive_evidence",
      // What a material said before it was changed (sources/versions.ts): the texts are files of this device.
      "source_versions",
      // Only finished situation cases are portable, not this device’s delivery or dedupe state.
      "situation_feedback", "situation_seen", "situation_guest_asks", "situation_escalations", "situation_marks",
      // Live goals measure this machine's delegation worktree; unlike portable task/checkpoint history, never resume them on a pulled device.
      "board_peer_polls", "agent_work_tasks", "improve_goals", "improve_rounds", "flow_signals", "item_follow_cursors", "git_commit_cursors",
      // Takeover steps can hold live execution approvals; pull merges the change, not its execution queue.
      "item_change_steps",
      // Who wrote and who read each page on this device, and what its nightly audits found (quality/audit.ts).
      "page_writes", "page_reads", "page_helps", "quality_audits",
      // Subscriptions and pending external writes are tied to this device's connections.
      "item_provider_targets", "external_item_links", "item_provider_writes",
      // Decision material and the source-to-sweep links remain private to this device.
      "decisions", "decision_sweeps", "decision_plan_layers", "output_checks",
      // Why this device's capture did not keep something (kernel/identity/capture/rules.ts), 90 days.
      "material_decisions",
      // Deleting on purpose (context/erasure): what an undo needs, and the fingerprint, never leave the device.
      "erasure_held", "erasure_prints",
      // Which messages link which document (sources/doc-links.ts): rebuilt from lark_messages.
      "lark_doc_links",
      // Who can see what in Feishu (auth/lark-readers-sync.ts): kept up by this device's own background listing.
      "lark_chat_members", "lark_chat_member_sync", "lark_doc_public",
      // Which copy of a group this device's 整理 read each message through (sources/chat-copies.ts): with its ingest cursors.
      // Likewise which copy read each version of a document kept in several copies (sources/doc-copies.ts).
      "chat_reads", "source_reads",
      // 临时档位只调本机等待读取的批次，拉到别的设备时沿用那里的排期。
      "source_reading_pace",
      // PostgreSQL ranking metadata and rebuilding cursors belong to this device.
      "text_index_state",
      // Each database owns its structure versions; they never travel as business data.
      "omem_module_versions",
      ...modules().flatMap(m => m.pull?.device ?? [])]);
    // The record of a deletion is carried out here rather than copied (context/erasure/devices.ts).
    const covered = new Set(["spaces", "sources", "lark_people", "erasures", "erasure_items", "capture_blocks", ...pullTables.map((t) => t.name)]);
    const tables = await all<{ name: string }>(app.db, "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '%_fts%' and name not like 'memory_fts%'");
    expect(tables.map((t) => t.name).filter((n) => !derived.has(n) && !device.has(n) && !covered.has(n))).toEqual([]);
  });

  it.each([true, false])("keeps source versions, model sends, injection renders and decision plans local in snapshots and on overwrite (strip=%s)", async strip => {
    const local = await testApp(), remote = await testApp();
    const addVersion = async (app: App, text: string) => {
      const doc = { spaceId: "personal", kind: "doc", uri: `travel-${text}.md`, title: "报销制度" } as const;
      const { id } = await upsertSource(app, { ...doc, text });
      const at = "2026-01-01T00:00:00.000Z";
      await run(app.db, "update sources set updated_at = ? where id = ?", at, id);
      await upsertSource(app, { ...doc, text: "新版" });
      expect(await versionAt(app, id, at)).toMatchObject({ text });
      return { id, at };
    };
    const original = await addVersion(local, "本机旧版");
    const remoteDoc = await addVersion(remote, "对方旧版");
    await run(remote.db, "insert into work_products(source_id,source_hash,writes,last_at) values(?,'version',1,'1')", remoteDoc.id);
    await run(remote.db, `insert into eval_leads(id,user_id,run_id,space_id,conversation_id,reason,question,gap,scope_key,state,created_at,updated_at)
      values('lead','owner','r','personal','c','followup','如何退款','旧范围','scope','waiting','1','1')`);
    await run(remote.db, "insert into eval_cohorts(id,user_id,name,edition,purpose,revisions,created_at) values('set','owner','退款',1,'debug','[]','1')");
    const localOnly = async (opened: App) => {
      expect(await all(opened.db, "select id from eval_leads")).toEqual([]);
      expect(await all(opened.db, "select source_id from work_products")).toEqual([]);
    };
    for (const [app, n] of [[local, 1], [remote, 2]] as const) {
      await run(app.db, "insert into model_sends(day,site,task,provider,model,outcome,sends,tokens_in,tokens_out) values('2026-12-19','oneoff','embed','demo','small','ok',?,0,0)", n);
      await run(app.db, "insert into injection_renders values('2026-12-19','work.summary','turn',?,20,0,1)", n);
      await run(app.db, `insert into decision_plan_layers(id,task,scope,scope_id,patch,status,"by",by_user,reason,created_at,replaces)
        values(?,'ingest-precheck','global','','{"locked":["mine"]}','reverted','user','owner','锁题','2026-12-19',null),
              (?,'ingest-precheck','global','','{"locked":["facts"]}','active','user','owner','改锁题','2026-12-20',?)`,
        `old-${n}`, `current-${n}`, `old-${n}`);
    }
    if (!strip) {
      const own = await snapshot(remote, { parts: ["files"], own: true });
      const opened = await App.open(own.dbDir);
      try {
        expect(await all(opened.db, "select sends from model_sends")).toEqual([]);
        await localOnly(opened);
        expect(await all(opened.db, "select id from eval_cohorts")).toEqual([{ id: "set" }]);
        expect(await all(opened.db, "select id from decision_plan_layers order by id")).toEqual([{ id: "current-2" }, { id: "old-2" }]);
      } finally { opened.db.close(); cleanupFetched(own); }
    }
    const copy = await snapshot(remote, { parts: ["files"], strip });
    local.db.close();
    remote.db.close();
    try {
      const opened = await App.open(copy.dbDir);
      try {
        expect(await all(opened.db, "select sends from model_sends")).toEqual([]);
        await localOnly(opened);
        expect(await all(opened.db, "select id from eval_cohorts")).toEqual([]);
        expect(await all(opened.db, "select blocks from injection_renders")).toEqual([]);
        expect(await all(opened.db, "select id from decision_plan_layers")).toEqual([]);
        expect((await versionUsage(opened)).count).toBe(0);
        if (!strip) await addVersion(opened, "旧设备带来的记录");
      }
      finally { opened.db.close(); }
      const backup = await overwriteLocal(local.home, copy);
      if (!strip) {
        const before = await App.open(backup);
        try { expect(await versionAt(before, original.id, original.at)).toMatchObject({ text: "本机旧版" }); }
        finally { before.db.close(); }
      }
      const restored = await App.open(local.home);
      try {
        expect((await versionUsage(restored)).count).toBe(0);
        expect(await all(restored.db, "select sends from model_sends")).toEqual([{ sends: 1 }]);
        expect(await all(restored.db, "select blocks from injection_renders")).toEqual([{ blocks: 1 }]);
        expect(await all(restored.db, "select id,replaces from decision_plan_layers order by id")).toEqual([
          { id: "current-1", replaces: "old-1" }, { id: "old-1", replaces: null },
        ]);
      }
      finally { restored.db.close(); }
    } finally { cleanupFetched(copy); }
  });

  it.each([true, false])("keeps situation marks, escalation waits and guest limits on their own device (strip=%s)", async strip => {
    const local = await testApp(), remote = await testApp();
    for (const [app, id] of [[local, "local"], [remote, "remote"]] as const) {
      await run(app.db, "insert into situation_guest_asks(message_id,sender_id,at) values(?,?,'2026-11-29')", id, id);
      await run(app.db, "insert into situation_marks(instance_id,context_id,kind,at,data) values(?,'demo','shadow','2026-11-29','{}')", id);
      await run(app.db, "insert into situation_escalations(id,instance_id,context_id,scene,note,status,due_at,started_at,run_id) values(?,?,'demo','{}','卡点','waiting','2026-11-29','2026-11-29','demo-run')", id, id);
    }
    const f = await snapshot(remote, { parts: ["files"], strip });
    let closed = false;
    try {
      const copied = await App.open(f.dbDir);
      for (const table of ["situation_guest_asks", "situation_marks", "situation_escalations"]) expect(await all(copied.db, `select * from ${table}`)).toEqual([]);
      copied.db.close();
      await mergeLibrary(local, f);
      expect(await all(local.db, "select id from situation_escalations")).toEqual([{ id: "local" }]);
      expect(await all(local.db, "select message_id from situation_guest_asks")).toEqual([{ message_id: "local" }]);
      expect(await all(local.db, "select instance_id from situation_marks")).toEqual([{ instance_id: "local" }]);
      local.db.close();
      closed = true;
      await overwriteLocal(local.home, f);
      const reopened = await App.open(local.home);
      for (const table of ["situation_guest_asks", "situation_marks", "situation_escalations"]) expect(await all(reopened.db, `select * from ${table}`)).toEqual([]);
      reopened.db.close();
    } finally {
      if (!closed) local.db.close();
      remote.db.close();
      cleanupFetched(f);
    }
  });

  it("设备合并保留同一条消息的回复和补记的结论", async () => {
    const local = await testApp(), remote = await testApp();
    await noteHandling(remote, { event: "om_a", actor: "watch", decision: "drafted", verdict: "answered" });
    await noteVerdict(remote, { event: "om_a", actor: "watch", stage: "prefilter", verdict: "escalate" });
    const copy = await snapshot(remote, { parts: ["files"], strip: true });
    try {
      await mergeLibrary(local, copy);
      expect(await all(local.db, "select decision, verdict from handled_messages where message_id='om_a' order by channel")).toEqual([
        { decision: "drafted", verdict: "answered" }, { decision: null, verdict: "escalate" },
      ]);
    } finally { cleanupFetched(copy); local.db.close(); remote.db.close(); }
  });

  it.each([false, true])("holiday caches stay local in snapshots and merges (strip=%s)", async strip => {
    const local = await testApp(), remote = await testApp();
    for (const [app, key] of [[local, "local-cache"], [remote, "remote-cache"]] as const) {
      await run(app.db, "insert into holiday_days values(?,?,?,?,?)", key, "2026-01-01", 1, "新年", "2026-11-29");
      await run(app.db, "insert into holiday_fetches values(?,?,?,?,?,?)", key, 2026, "2026-11-29", 1, "2026-11-29", null);
    }
    const copy = await snapshot(remote, { parts: ["files"], strip });
    try {
      const opened = await App.open(copy.dbDir);
      try { expect(await all(opened.db, "select * from holiday_days")).toEqual([]); expect(await all(opened.db, "select * from holiday_fetches")).toEqual([]); }
      finally { opened.db.close(); }
      await mergeLibrary(local, copy);
      expect(await all(local.db, "select source_key from holiday_days")).toEqual([{ source_key: "local-cache" }]);
      expect(await all(local.db, "select source_key from holiday_fetches")).toEqual([{ source_key: "local-cache" }]);
    } finally { cleanupFetched(copy); local.db.close(); remote.db.close(); }
  });

  it.each([{ legacy: false, strip: true }, { legacy: true, strip: false }])(
    "removes provider links and pending writes while retaining the imported item (legacy=$legacy, strip=$strip)", async ({ legacy, strip }) => {
    const app = await testApp();
    const item = await upsertItem(app, undefined, { title: "外部条目" });
    const at = new Date().toISOString();
    await run(app.db, `insert into item_provider_targets(id,provider,target,user_id,space_id,mode,import_mode,cursor,scope)
      values('target','sample:issues','project','owner','personal','direct','direct','page-2','user:owner')`);
    await run(app.db, `insert into external_item_links(item_id,target_id,provider,home_space,subjects,external_key,synced_at,snapshot) values(?,'target','sample:issues','personal','{}','one',?,'{}')`, item.id, at);
    await run(app.db, `insert into item_provider_writes(id,item_id,status,revision,state) values('write',?,'done','v1','ready')`, item.id);
    await run(app.db, "insert into plugin_subscriptions(plugin,subscriber,type) values('sample','sample:work','item.status')");
    await run(app.db, "insert into plugin_events(seq,id,at,user_id,body) values(1,'event',?,'owner','{}')", at);
    await run(app.db, "insert into plugin_deliveries(subscriber,seq,entity) values('sample:work',1,?)", item.id);
    if (legacy) await sqliteExec(app.db, "alter table external_item_links rename to item_provider_links");
    const copy = await snapshot(app, { parts: ["files"], strip });
    const restored = await App.open(copy.dbDir);
    try {
      // Older names are filtered on the sender. The recipient always uses its own schema.
      expect(await sqliteOne(restored.db, "select name from sqlite_schema where name='item_provider_links'")).toBeUndefined();
      for (const table of ["item_provider_targets", "external_item_links", "item_provider_writes", "plugin_events", "plugin_deliveries", "plugin_subscriptions"]) {
        expect(await one(restored.db, `select count(*) n from ${table}`)).toEqual({ n: 0 });
      }
      expect(await one(restored.db, "select title from items where id=?", item.id)).toEqual({ title: "外部条目" });
      expect(await sqliteOne(restored.db, "pragma integrity_check")).toEqual({ integrity_check: "ok" });
    } finally {
      restored.db.close();
      cleanupFetched(copy);
      app.db.close();
    }
  });

  it("keeps Git signals, follow cursors and operation facts on this device during pulls", async () => {
    const local = await testApp(), remote = await testApp();
    for (const [app, note] of [[local, "local observation"], [remote, "remote observation"]] as const)
      await run(app.db, "insert into flow_signals(at,type,keys,item_id,stage_id,outcome) values(?,?,?,?,?,?)", "2026-11-15", "git.pushed", "[]", "demo", "push", note);
    for (const [app, source] of [[local, "local_source"], [remote, "remote_source"]] as const)
      await run(app.db, "insert into item_follow_cursors(item_id,source_id,started_at,line,source_updated_at,updated_at) values('demo',?,'2026-11-15',12,'2026-11-15','2026-11-15')", source);
    for (const [app, commit] of [[local, "local_commit"], [remote, "remote_commit"]] as const)
      await run(app.db, "insert into git_commit_cursors(space_id,branch,commit_id,updated_at,tip,tip_at) values('demo','main',?,'2026-11-15',?,'2026-11-15')", commit, commit);
    for (const [app, id] of [[local, "local"], [remote, "remote"]] as const) {
      await setOperationFact(app, "owner", { plugin: "acme:account", op: id, effect: "read" });
      await run(app.db, "insert into pulled_repositories(space_id,checkout) values('personal',?)", id);
      const item = await upsertItem(app, undefined, { title: "外部事项" });
      await run(app.db, `insert into plugin_hook_deliveries(id,plugin,name,received_at,status,format,body,envelope,due_at)
        values(?,'demo','events',0,'pending','webhook','{}','{}',0)`, id);
      await run(app.db, `insert into item_provider_targets(id,provider,target,user_id,space_id,mode,import_mode,cursor,scope)
        values(?,'demo:issues','repo','owner','personal','confirm','direct','page2','user:owner')`, id);
      await run(app.db, "insert into external_item_links(item_id,target_id,provider,home_space,subjects,external_key,synced_at,snapshot) values(?,?,'demo:issues','personal','{}','a','2026-11-21','{}')", item.id, id);
      await run(app.db, "insert into item_provider_writes(id,item_id,status,revision,state) values(?,?,'done','v1','pending')", id, item.id);
    }
    const f = await snapshot(remote);
    let localClosed = false;
    try {
      const copied = await App.open(f.dbDir);
      expect(await all(copied.db, "select * from pulled_repositories")).toEqual([]);
      expect(await listOperationFacts(copied, "owner")).toEqual([]);
      // Even a snapshot containing another device's checkout registrations confers no local grant.
      await run(copied.db, "insert into pulled_repositories values('personal','foreign-copy')");
      expect(await all(copied.db, "select id from plugin_hook_deliveries")).toEqual([]);
      expect(await all(copied.db, "select * from item_provider_targets")).toEqual([]);
      expect(await all(copied.db, "select * from item_provider_writes")).toEqual([]);
      try { expect(await all(copied.db, "select * from flow_signals")).toEqual([]); expect(await all(copied.db, "select * from item_follow_cursors")).toEqual([]); expect(await all(copied.db, "select * from git_commit_cursors")).toEqual([]); }
      finally { copied.db.close(); }
      await mergeLibrary(local, f);
      expect((await listOperationFacts(local, "owner")).map(fact => fact.op)).toEqual(["local"]);
      expect(await all(local.db, "select checkout from pulled_repositories")).toEqual([{ checkout: "local" }]);
      expect(await all(local.db, "select id from plugin_hook_deliveries")).toEqual([{ id: "local" }]);
      expect(await all(local.db, "select outcome from flow_signals")).toEqual([{ outcome: "local observation" }]);
      expect(await all(local.db, "select source_id,line from item_follow_cursors")).toEqual([{ source_id: "local_source", line: 12 }]);
      expect(await all(local.db, "select commit_id from git_commit_cursors")).toEqual([{ commit_id: "local_commit" }]);
      local.db.close(); localClosed = true;
      await overwriteLocal(local.home, f);
      const after = await App.open(local.home);
      expect((await listOperationFacts(after, "owner")).map(fact => fact.op)).toEqual(["local"]);
      expect(await all(after.db, "select * from pulled_repositories")).toEqual([]);
      expect(await all(after.db, "select id,status from plugin_hook_deliveries")).toEqual([{ id: "local", status: "pending" }]);
      expect(await all(after.db, "select id,cursor from item_provider_targets")).toEqual([{ id: "local", cursor: null }]);
      expect(await all(after.db, "select * from item_provider_writes")).toEqual([]);
      expect(await all(after.db, "select commit_id from git_commit_cursors")).toEqual([{ commit_id: "local_commit" }]);
      try { expect(await all(after.db, "select outcome from flow_signals")).toEqual([{ outcome: "local observation" }]); expect(await all(after.db, "select source_id,line from item_follow_cursors")).toEqual([{ source_id: "local_source", line: 12 }]); }
      finally { after.db.close(); }
    } finally {
      cleanupFetched(f); remote.db.close(); if (!localClosed) local.db.close();
      rmSync(local.home, { recursive: true, force: true }); rmSync(remote.home, { recursive: true, force: true });
    }
  });

  it("merges forked chats, relocates remote citations and structured lines without renumbering local lines", async () => {
    const local = await testApp();
    const remote = await testApp();
    const a = await appendToSource(local, { spaceId: "personal", kind: "chat", uri: "chat:demo", title: "讨论", lines: ["共同消息", "本地消息"] });
    const b = await appendToSource(remote, { spaceId: "personal", kind: "chat", uri: "chat:demo", title: "讨论", lines: ["共同消息", "远端消息"] });
    const memory = await remember(remote, { spaceId: "personal", kind: "fact", content: "发布在周五", asks: ["这周什么时候上线"], tags: ["发布安排"], sourceRefs: [`src:${b.id}#L2`] });
    const followed = await upsertItem(remote, undefined, { title: "示例退款", sourceRefs: [`src:${b.id}#L2`] });
    await run(remote.db, "insert into item_changes(id,item_id,at,type,summary,refs,run_id,updated_at) values('change_demo',?,'2026-11-15','scope','小王提出补退运费',?,'run_demo','2026-11-15')", followed.id, JSON.stringify([`src:${b.id}#L2`]));
    await run(remote.db, "insert into source_notes(source_id,line_start,line_end,kind,note,created_at) values(?,2,2,'key','关键依据','2026-01-01')", b.id);
    await run(remote.db, "insert into lark_messages(message_id,chat_id,create_ms,source_id,line) values('msg_remote','chat_demo',1,?,2)", b.id);
    await run(remote.db, "insert into cards(id,space_id,front,back,state,due_at,created_at) values('card_demo','personal',?,'123456789012345678901234567890','{}','2026-01-01','2026-01-01')", `[依据](src:${b.id}#L2)`);
    await writePage(remote, "personal", "chat", { meta: { title: "讨论" }, body: `[依据](src:${b.id}#L2)` });
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f, { dryRun: true });
      await mergeLibrary(local, f);
      expect((await one<{ text: string }>(local.db, "select text from sources where id = ?", a.id))!.text).toBe("共同消息\n本地消息\n远端消息");
      expect((await one<{ source_refs: string }>(local.db, "select source_refs from memories where id = ?", memory.id))!.source_refs).toContain(`src:${a.id}#L3`);
      expect(await one(local.db, "select asks,tags from memories where id=?", memory.id)).toMatchObject({ asks: '["这周什么时候上线"]', tags: '["发布安排"]' });
      expect((await one<{ refs: string }>(local.db, "select refs from item_changes where id='change_demo'"))!.refs).toContain(`src:${a.id}#L3`);
      expect(await one(local.db, "select source_id,line_start,line_end from source_notes")).toMatchObject({ source_id: a.id, line_start: 3, line_end: 3 });
      expect(await one(local.db, "select source_id,line from lark_messages")).toMatchObject({ source_id: a.id, line: 3 });
      expect(await one(local.db, "select front,back from cards where id='card_demo'")).toMatchObject({ front: `[依据](src:${a.id}#L3)`, back: "123456789012345678901234567890" });
      expect(readFileSync(join(local.libraryDir, "personal/wiki/chat.md"), "utf8")).toContain(`src:${a.id}#L3`);
      await mergeLibrary(local, f);
      expect(await all(local.db, "select * from source_notes")).toHaveLength(1);
      expect(await all(local.db, "select * from item_changes")).toHaveLength(1);
      expect((await one<{ text: string }>(local.db, "select text from sources where id = ?", a.id))!.text.split("\n")).toHaveLength(3);
    } finally { cleanupFetched(f); }
  });

  it("keeps independently allocated annotation and finding IDs, follows merged findings and later decisions", async () => {
    const local = await testApp();
    const remote = await testApp();
    for (const app of [local, remote]) await createSpace(app, { id: "lesson-demo", name: "示例仓库", kind: "repo" });
    const sources = await seqMap([local, remote], (app) => upsertSource(app, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "计划", text: "正文" }));
    const runs = await seqMap([local, remote], (app) => createRun(app, { userId: "owner", kind: "code", spaceId: "lesson-demo", title: "评审", input: { repos: ["lesson-demo"] } }));
    for (const [i, app] of [local, remote].entries()) {
      await run(app.db, "insert into reviews(id,code_run_id,check_name,verdict,created_at) values(?,?,'functional','changes',strftime('%Y-%m-%dT%H:%M:%fZ','now'))", `review_${i}`, runs[i].id);
      await run(app.db, "insert into review_findings(review_id,severity,title) values(?,'P2',?)", `review_${i}`, `问题 ${i}`);
      await run(app.db, "insert into source_notes(source_id,kind,note,created_at) values(?,'key',?,'2026-01-01')", sources[i].id, `标注 ${i}`);
    }
    await run(remote.db, "insert into review_findings(review_id,severity,title,merged_into,state) values('review_1','P2','重复问题',1,'merged')");
    await run(remote.db, "update runs set output = ?, status = 'done', finished_at = '2026-01-02' where id = ?", JSON.stringify({ reviewLead: { rulings: [{ id: 2, decision: "merge", into: 1 }] } }), runs[1].id);
    await run(remote.db, "update review_findings set state='accepted' where id=1");
    const lesson = await proposeLesson(remote, "coach", { space: "lesson-demo", text: "查询材料时必须同时限定当前空间", findings: [1] });
    let f = await snapshot(remote);
    try { await mergeLibrary(local, f); } finally { cleanupFetched(f); }
    const findings = await all<{ id: number; title: string; merged_into: number | null }>(local.db, "select id,title,merged_into from review_findings");
    const first = findings.find((r) => r.title === "问题 1")!;
    const merged = findings.find((r) => r.title === "重复问题")!;
    expect(findings).toHaveLength(3);
    expect(merged.merged_into).toBe(first.id);
    expect((await listLessons(local, "lesson-demo")).find(l => l.id === lesson.id)?.evidence).toEqual([{ run: runs[1].id, finding: first.id }]);
    expect(await previousLessonMaterial(local, "lesson-demo", runs[0].id, [{ id: 0, title: "问题 1", file_path: null }])).toContain(`#${first.id}：`);
    expect(await all(local.db, "select * from source_notes")).toHaveLength(2);
    expect(JSON.parse((await one<{ output: string }>(local.db, "select output from runs where id = ?", runs[1].id))!.output).reviewLead.rulings).toEqual([{ id: merged.id, decision: "merge", into: first.id }]);
    await new Promise((r) => setTimeout(r, 10));
    await run(remote.db, "update review_findings set decision = 'wontfix', decision_note = '保持现有行为' where id = 1");
    f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      expect(await one(local.db, "select decision,decision_note from review_findings where id = ?", first.id)).toMatchObject({ decision: "wontfix", decision_note: "保持现有行为" });
      await mergeLibrary(local, f);
      expect(await all(local.db, "select * from review_findings")).toHaveLength(3);
    } finally { cleanupFetched(f); }
  });

  it("does not cancel a local job when the peer has a copy of its ID", async () => {
    const local = await testApp();
    const remote = await testApp();
    const active = await createRun(local, { userId: "owner", kind: "heartbeat", title: "本地任务" });
    const copied = await createRun(remote, { userId: "owner", kind: "heartbeat", title: "远端副本" });
    await run(remote.db, "update runs set id = ? where id = ?", active.id, copied.id);
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      expect(await one(local.db, "select status,title from runs where id = ?", active.id)).toMatchObject({ status: "queued", title: "本地任务" });
    } finally { cleanupFetched(f); }
  });

  it("accepts a later remote completion and answer after cancelling their imported pending copies", async () => {
    const local = await testApp();
    const remote = await testApp();
    await createSpace(remote, { id: "project", name: "项目 A" });
    for (const id of ["first", "second"]) {
      await createUser(remote, { id, name: id, role: "member" });
      await addMember(remote, "project", id, "manager");
    }
    const shared = await createAsk(remote, { runId: null, userId: "first", decision: { action: "space.manage", spaceId: "project" },
      question: "是否采纳这份团队技能", context: { noCard: true } });
    const history = async () => (await listAsks(local, { userId: "second" })).find(a => a.id === shared.id);
    const job = await createRun(remote, { userId: "owner", kind: "heartbeat", title: "巡检" });
    await run(remote.db, "update runs set created_at='2026-01-01' where id=?", job.id);
    await run(remote.db, "insert into asks(id,run_id,kind,created_at) values('question_demo',?,'question','2026-01-01')", job.id);
    await run(remote.db, "update asks set sync_updated_at='2026-01-01' where id='question_demo'");
    let f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      expect(await one(local.db, "select status from runs where id=?", job.id)).toMatchObject({ status: "cancelled" });
      expect(await one(local.db, "select status from asks where id='question_demo'")).toMatchObject({ status: "cancelled" });
      expect(await history()).toMatchObject({ status: "cancelled" });
      expect(await listAsks(local, { userId: "second", status: "pending" })).toEqual([]);
    } finally { cleanupFetched(f); }
    await run(remote.db, "update runs set status='done',finished_at='2026-01-02',output='{}' where id=?", job.id);
    await run(remote.db, "update asks set status='answered',answer='周五',sync_updated_at='2026-01-02' where id='question_demo'");
    await run(remote.db, "update asks set status='answered',answered_by='first',answer='同意',sync_updated_at='2099-01-02' where id=?", shared.id);
    f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      expect(await one(local.db, "select status from runs where id=?", job.id)).toMatchObject({ status: "done" });
      expect(await one(local.db, "select status,answer from asks where id='question_demo'")).toMatchObject({ status: "answered", answer: "周五" });
      expect(await history()).toMatchObject({ status: "answered", answeredBy: "first", answer: "同意" });
      await run(local.db, "delete from space_members where space_id=? and user_id=?", "project", "second");
      expect(await history()).toBeUndefined();
    } finally { cleanupFetched(f); }
  });

  it("imports rules, schedules, quality and routing data, while keeping new execution disabled", async () => {
    const local = await testApp();
    const remote = await testApp();
    const a = await upsertSource(local, { spaceId: "personal", kind: "doc", uri: "rules.md", title: "约定", text: "约定" });
    const b = await upsertSource(remote, { spaceId: "personal", kind: "doc", uri: "rules.md", title: "约定", text: "约定" });
    await run(remote.db, "insert into rules(id,name,description,trigger,actions,enabled,created_at,updated_at) values('rule_demo','示例规则','检查新材料','{}','[]',1,'2026-01-01','2026-01-01')");
    await run(remote.db, "insert into schedules(id,kind,cron,enabled) values('custom','heartbeat','0 * * * *',1)");
    await run(remote.db, "insert into archive_rules(id,body) values('archive_demo','{}')");
    await run(remote.db, "insert into attention_rules(id,body) values('attention_demo','{}')");
    await run(remote.db, "insert into memory_rejections(id,space_id,tool,kind,content,at) values('reject_demo','personal','remember','fact','被退回的写入','2026-01-01')");
    await run(remote.db, "insert into shadow_writes(id,run_id,tool,at) values('shadow_demo','run_demo','remember','2026-01-01')");
    await run(remote.db, "insert into source_routes(source_id,origin_space,mode,reason) values(?,'personal','manual','本人指定') on conflict(source_id) do update set mode='manual',reason='本人指定'", b.id);
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      expect(await one(local.db, "select enabled,description from rules where id='rule_demo'")).toMatchObject({ enabled: 0, description: "检查新材料" });
      expect(await one(local.db, "select enabled from schedules where id='custom'")).toMatchObject({ enabled: 0 });
      expect(await one(local.db, "select source_id,mode from source_routes where source_id=?", a.id)).toMatchObject({ source_id: a.id, mode: "manual" });
      for (const table of ["archive_rules", "attention_rules", "memory_rejections", "shadow_writes"]) expect(await all(local.db, `select * from ${table}`)).toHaveLength(1);
      await mergeLibrary(local, f);
      for (const table of ["rules", "archive_rules", "attention_rules", "memory_rejections", "shadow_writes"]) expect(await all(local.db, `select * from ${table}`)).toHaveLength(1);
    } finally { cleanupFetched(f); }
  });

  it("rolls back an overwrite when restoring repositories fails", async () => {
    const local = await testApp();
    const remote = await testApp();
    await remember(local, { spaceId: "personal", kind: "fact", content: "原来的记忆" });
    writeFileSync(join(local.filesDir, "original.txt"), "keep");
    await createSpace(remote, { id: "demo", name: "示例", kind: "repo", rootPath: repo() });
    const f = await snapshot(remote);
    const manifestPath = join(f.dbDir, "pull-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.repositories[0].key = "../outside";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    local.db.close();
    try {
      await expect(() => overwriteLocal(local.home, f)).rejects.toThrow(/标识不合法/);
      const recovered = await App.open(local.home);
      try { expect(await one(recovered.db, "select content from memories")).toMatchObject({ content: "原来的记忆" }); }
      finally { recovered.db.close(); }
      expect(readFileSync(join(local.filesDir, "original.txt"), "utf8")).toBe("keep");
    } finally { cleanupFetched(f); }
  });

  it("restores branches, staged/unstaged/untracked files and linked worktrees, without hooks or ignored files", async () => {
    const local = await testApp();
    const remote = await testApp();
    const root = repo();
    await createSpace(remote, { id: "demo", name: "示例仓库", kind: "repo", rootPath: root });
    writeFileSync(join(root, "app.txt"), "staged\n");
    git(root, ["add", "app.txt"]);
    writeFileSync(join(root, "app.txt"), "unstaged\n");
    writeFileSync(join(root, "new.txt"), "new\n");
    // A link to a directory, as Agent tools leave them (one skills folder shared by two of them).
    mkdirSync(join(root, "guides"));
    writeFileSync(join(root, "guides/start.md"), "# 开始\n");
    let linked = true;
    try { symlinkSync("guides", join(root, "guides-link"), "dir"); } catch { linked = false; } // Windows without the privilege
    mkdirSync(join(root, "ignored"));
    writeFileSync(join(root, "ignored/secret.txt"), "local-only");
    writeFileSync(join(root, ".git/hooks/post-checkout"), "private hook");
    const job = await createRun(remote, { userId: "owner", kind: "code", spaceId: "demo", title: "改动" });
    const work = join(remote.runsDir, job.id, "work/demo");
    mkdirSync(join(remote.runsDir, job.id, "patches"), { recursive: true });
    git(root, ["worktree", "add", "-qb", "work/demo", work]);
    writeFileSync(join(work, "app.txt"), "worktree change\n");
    writeFileSync(join(remote.runsDir, job.id, "patches/demo.patch"), "patch data");
    await run(remote.db, "update runs set status='done', output=? where id=?", JSON.stringify({ worktrees: [{ path: work, root }] }), job.id);
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f, { dryRun: true });
      expect(existsSync(join(local.home, "repos"))).toBe(false);
      await mergeLibrary(local, f);
      const dest = (await getSpace(local, "demo")).rootPath!;
      const expectedCopies = [{ space_id: "demo", checkout: basename(dest) }];
      expect(await all(local.db, "select * from pulled_repositories")).toEqual(expectedCopies);
      expect(dest).not.toBe(root);
      expect(readFileSync(join(dest, "app.txt"), "utf8")).toBe("unstaged\n");
      expect(git(dest, ["show", ":app.txt"]).stdout).toBe("staged\n");
      expect(git(dest, ["rev-parse", "feature/demo"]).ok).toBe(true);
      expect(readFileSync(join(dest, "new.txt"), "utf8")).toBe("new\n");
      expect(readFileSync(join(dest, "guides/start.md"), "utf8")).toBe("# 开始\n");
      if (linked) {
        expect(readFileSync(join(dest, "guides-link/start.md"), "utf8")).toBe("# 开始\n");
        // Git for Windows lists a linked directory's files, not the link: it arrives as a directory there.
        if (process.platform !== "win32") expect(lstatSync(join(dest, "guides-link")).isSymbolicLink()).toBe(true);
      }
      expect(existsSync(join(dest, "ignored/secret.txt"))).toBe(false);
      expect(existsSync(join(dest, ".git/hooks/post-checkout"))).toBe(false);
      const out = JSON.parse((await one<{ output: string }>(local.db, "select output from runs where id=?", job.id))!.output);
      expect(readFileSync(join(out.worktrees[0].path, "app.txt"), "utf8")).toBe("worktree change\n");
      expect(git(out.worktrees[0].path, ["rev-parse", "HEAD"]).ok).toBe(true);
      expect(readFileSync(join(local.runsDir, job.id, "patches/demo.patch"), "utf8")).toBe("patch data");
    } finally { cleanupFetched(f); }
  });

  it("preserves local repository changes and retains diverged remote branches and files", async () => {
    const local = await testApp();
    const remote = await testApp();
    const remoteRoot = repo();
    const localRoot = mkdtempSync(join(tmpdir(), "omem-local-repo-"));
    git(localRoot, ["clone", "-q", remoteRoot, "."]);
    await createSpace(local, { id: "demo", name: "示例仓库", kind: "repo", rootPath: localRoot });
    await createSpace(remote, { id: "demo", name: "示例仓库", kind: "repo", rootPath: remoteRoot });
    writeFileSync(join(localRoot, "app.txt"), "local change\n");
    writeFileSync(join(remoteRoot, "app.txt"), "remote change\n");
    git(remoteRoot, ["commit", "-qam", "remote commit"]);
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      expect((await getSpace(local, "demo")).rootPath).toBe(localRoot);
      expect(readFileSync(join(localRoot, "app.txt"), "utf8")).toBe("local change\n");
      expect(git(localRoot, ["show", "refs/remotes/omem-pull/demo/main:app.txt"]).stdout).toBe("remote change\n");
      const saved = join(local.home, "repos/pulled", readdirSync(join(local.home, "repos/pulled"))[0]);
      expect(readFileSync(join(saved, "app.txt"), "utf8")).toBe("remote change\n");
    } finally { cleanupFetched(f); }
  });

  const support = sandboxSupport();
  it.skipIf(!support.ok)("已有本地工作区时，沙箱按空间读取拉取的远端副本 " + (support.reason ?? ""), async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-pull-view-"));
    vi.stubEnv("HOME", home);
    const local = await testApp(join(home, ".omem"));
    const remote = await testApp(join(home, "peer"));
    const remoteRoot = repo();
    const localRoot = join(home, "local");
    const cwd = join(home, "other-project");
    mkdirSync(cwd);
    let fetched: Fetched | undefined;
    try {
      expect(git(home, ["clone", "-q", remoteRoot, localRoot]).ok).toBe(true);
      for (const [app, rootPath] of [[local, localRoot], [remote, remoteRoot]] as const)
        await createSpace(app, { id: "demo", name: "示例仓库", kind: "repo", rootPath });
      writeFileSync(join(localRoot, "app.txt"), "local edits");
      writeFileSync(join(remoteRoot, "app.txt"), "remote edits");
      writeFileSync(join(remoteRoot, "draft.txt"), "untracked");
      writeFileSync(join(remoteRoot, ".env"), "fixture");
      expect(git(remoteRoot, ["add", ".env"]).ok).toBe(true);

      fetched = await snapshot(remote);
      const pulled = join(local.home, "repos", "pulled");
      await mergeLibrary(local, fetched, { dryRun: true });
      expect(existsSync(pulled)).toBe(false);
      await mergeLibrary(local, fetched);
      const [checkout] = readdirSync(pulled);
      await mergeLibrary(local, fetched);
      expect(await all(local.db, "select space_id, checkout from pulled_repositories")).toEqual([{ space_id: "demo", checkout }]);
      expect((await getSpace(local, "demo")).rootPath).toBe(localRoot);
      expect(readFileSync(join(localRoot, "app.txt"), "utf8")).toBe("local edits");

      // A previous copy beside the registered checkout has no verified space on this device.
      mkdirSync(join(pulled, "old-copy"));
      writeFileSync(join(pulled, "old-copy", "app.txt"), "old");
      const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
      local.config.agents.ownSandbox.mode = "require";
      for (const id of ["reader", "visitor"]) await createUser(local, { id, name: id });
      await addMember(local, "demo", "reader", "reader");
      for (const userId of ["owner", "reader", "visitor"]) {
        const { box } = await ownRun(local, profile, cwd, false, undefined, { userId });
        const script = userId === "visitor"
          ? ['test -d "$1"', 'test -z "$(ls -A "$1")"', 'test ! -e "$1/pulled"', '! cat "$1/pulled/$2/app.txt" 2>/dev/null']
          : ['test "$(ls -A "$1/pulled")" = "$2"', 'cd "$1/pulled/$2"', 'test "$(cat app.txt)" = "remote edits"',
            'test ! -w app.txt', 'test ! -e draft.txt', 'test ! -e .env'];
        const child = launch("/bin/sh", ["-ec", script.join("\n"), "sh", join(local.home, "repos"), checkout], { cwd, ownSandbox: box });
        let errors = "";
        child.stderr.on("data", b => errors += b);
        expect((await once(child, "close"))[0], userId + " " + errors).toBe(0);
      }
    } finally {
      if (fetched) cleanupFetched(fetched);
      remote.db.close();
      local.db.close();
      vi.unstubAllEnvs();
      rmSync(remoteRoot, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("restores a repository on the branch a new repository starts with, and keeps the attachments when a repository fails", async () => {
    const local = await testApp();
    const remote = await testApp();
    // No `-b`: the branch is the name `git init` gives here, the one the restored copy starts on too.
    const root = mkdtempSync(join(tmpdir(), "omem-repo-test-"));
    git(root, ["init", "-q"]);
    git(root, ["config", "user.name", "test"]);
    git(root, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(root, "app.txt"), "base\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "initial"]);
    await createSpace(remote, { id: "demo", name: "示例仓库", kind: "repo", rootPath: root });
    writeFileSync(join(remote.filesDir, "0123456789abcdef.png"), "image");
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      const dest = (await getSpace(local, "demo")).rootPath!;
      expect(readFileSync(join(dest, "app.txt"), "utf8")).toBe("base\n");
      expect(git(dest, ["rev-parse", "HEAD"]).stdout.trim()).toBe(git(root, ["rev-parse", "HEAD"]).stdout.trim());
    } finally { cleanupFetched(f); }

    // A snapshot whose repository cannot be restored: the attachments are already in place.
    const other = await testApp();
    const g = await snapshot(remote);
    const manifestPath = join(g.dbDir, "pull-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.repositories[0].key = "../outside";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    try {
      await expect(() => mergeLibrary(other, g)).rejects.toThrow(/标识不合法/);
      expect(readFileSync(join(other.filesDir, "0123456789abcdef.png"), "utf8")).toBe("image");
    } finally { cleanupFetched(g); }
  });

  it("fast-forwards a clean existing checkout and restores checked-out submodules", async () => {
    const local = await testApp();
    const remote = await testApp();
    const root = repo();
    const sub = repo();
    expect(git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "libs/sub"]).ok).toBe(true);
    git(root, ["commit", "-qm", "add submodule"]);
    const localRoot = mkdtempSync(join(tmpdir(), "omem-fast-forward-"));
    // Byte-exact checkout on Windows too (a global autocrlf rewrites line ends).
    git(localRoot, ["clone", "-q", "-c", "core.autocrlf=false", root, "."]);
    await createSpace(local, { id: "demo", name: "示例仓库", kind: "repo", rootPath: localRoot });
    await createSpace(remote, { id: "demo", name: "示例仓库", kind: "repo", rootPath: root });
    writeFileSync(join(root, "app.txt"), "new commit\n");
    git(root, ["commit", "-qam", "new commit"]);
    const f = await snapshot(remote);
    try {
      await mergeLibrary(local, f);
      // The uninitialised local submodule stays that way; the complete remote snapshot is independent.
      expect(git(localRoot, ["rev-parse", "HEAD"]).stdout).toBe(git(root, ["rev-parse", "HEAD"]).stdout);
      const saved = join(local.home, "repos/pulled", readdirSync(join(local.home, "repos/pulled"))[0]);
      expect(git(join(saved, "libs/sub"), ["rev-parse", "HEAD"]).stdout).toBe(git(sub, ["rev-parse", "HEAD"]).stdout);
      // The restored checkout follows this machine's line-end setting (autocrlf on Windows).
      expect(readFileSync(join(saved, "libs/sub/app.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("base\n");
    } finally { cleanupFetched(f); }
  });

  // The fake ssh is a shell script on PATH, which Windows cannot run as "ssh".
  it.skipIf(process.platform === "win32")("SSH fetch includes a remote-only original and embedded media, and overwrite keeps every fetched file", async () => {
    const local = await testApp();
    const remote = await testApp();
    await upsertSource(remote, { spaceId: "personal", kind: "doc", uri: "report", title: "报告", text: "![图](/api/files/abcdef0123456789.png)", meta: { original: "0123456789abcdef.pdf" } });
    writeFileSync(join(remote.filesDir, "0123456789abcdef.pdf"), "document");
    writeFileSync(join(remote.filesDir, "abcdef0123456789.png"), "image");
    writeFileSync(join(local.filesDir, "0123456789abcdef.pdf"), "document");
    await run(local.db, "insert into api_tokens(token_hash,user_id,label,created_at) values('local_hash','owner','local','2026-01-01')");
    await run(remote.db, "insert into api_tokens(token_hash,user_id,label,created_at) values('remote_hash','owner','remote','2026-01-01')");
    await run(local.db, "insert or replace into kv(key,value) values('capture_demo','local cursor')");
    await run(remote.db, "insert or replace into kv(key,value) values('capture_demo','remote cursor')");
    for (const [app, id] of [[local, "local-session"], [remote, "remote-session"]] as const)
      await run(app.db, "insert into session_cleanup(backend_key,session_id,transport,owner_pid,retry_at) values('doubao:app',?,'doubao-cli',1,'')", id);
    const cloudRun = await createRun(remote, { userId: "owner", kind: "ask", title: "远端读取" });
    await run(remote.db, "insert into cloud_tool_usage(run_id,calls,at) values(?,2,?)", cloudRun.id, cloudRun.createdAt);
    const bin = mkdtempSync(join(tmpdir(), "omem-ssh-test-"));
    writeFileSync(join(bin, "ssh"), '#!/bin/sh\nexec /bin/sh -c "$4"\n');
    chmodSync(join(bin, "ssh"), 0o755);
    const savedPath = process.env.PATH;
    let f: Fetched;
    try {
      process.env.PATH = `${bin}:${savedPath}`;
      f = await fetchRemote(local, "fixture", remote.home);
    } finally { process.env.PATH = savedPath; }
    const home = local.home;
    local.db.close();
    try {
      expect(existsSync(join(f.dbDir, "omem.db"))).toBe(false);
      expect(await all(f.database!.db, "select * from session_cleanup")).toEqual([]);
      expect(await all(f.database!.db, "select * from cloud_tool_usage")).toEqual([]);
      const backup = await overwriteLocal(home, f);
      expect(readFileSync(join(home, "files/0123456789abcdef.pdf"), "utf8")).toBe("document");
      expect(readFileSync(join(home, "files/abcdef0123456789.png"), "utf8")).toBe("image");
      expect(readFileSync(join(backup, "files/0123456789abcdef.pdf"), "utf8")).toBe("document");
      const after = await App.open(home);
      try {
        expect(await all(after.db, "select token_hash from api_tokens")).toEqual([{ token_hash: "local_hash" }]);
        expect(await one(after.db, "select value from kv where key='capture_demo'")).toMatchObject({ value: "local cursor" });
        expect(await all(after.db, "select session_id from session_cleanup")).toEqual([{ session_id: "local-session" }]);
      } finally { after.db.close(); }
    } finally { cleanupFetched(f); }
  });
});
