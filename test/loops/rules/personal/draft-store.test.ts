import { rmSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { App } from "../../../../src/core/app.ts";
import { all, dbBackend, exec, one, run, tx } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, updateUser } from "../../../../src/core/users.ts";
import { createSession } from "../../../../src/kernel/identity/login/sessions.ts";
import { can } from "../../../../src/kernel/identity/permissions.ts";
import { readerChats } from "../../../../src/kernel/identity/chat-readers.ts";
import { listRules, persistRule } from "../../../../src/loops/rules/store.ts";
import { PERSONAL_RULE_DRAFT_TRIAL_DDL } from "../../../../src/loops/rules/personal/draft-schema.ts";
import { personalProjectDraft, personalRuleDraft, type PersonalRuleDraftResult } from "../../../../src/loops/rules/personal/draft-store.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
const workers: Worker[] = [];
const alice = "draft-fixture-alice", bob = "draft-fixture-bob", admin = "draft-fixture-admin", team = "draft-fixture-team";
const draft = { name: "合成值班草稿", description: "只用于验证私人编辑" };
const actor = (userId: string) => ({ userId });
const seat = () => new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.terminate();
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
function grant(app: App, userId: string) {
  run(app.db, "insert into personal_rule_storage_grants(personal_owner_id,allowed) values(?,1)", userId);
}
function fixture() {
  const app = testApp();
  apps.push(app);
  exec(app.db, PERSONAL_RULE_DRAFT_TRIAL_DDL);
  createSpace(app, { id: team, name: "合成值班队列", kind: "project" });
  for (const userId of [alice, bob, admin]) {
    createUser(app, { id: userId, name: userId, role: userId === admin ? "admin" : "member" });
    addMember(app, team, userId, userId === admin ? "manager" : "editor");
  }
  grant(app, alice);
  grant(app, bob);
  return app;
}
function created(app: App, userId = alice) {
  const made = personalRuleDraft(app, actor(userId), { op: "create", draft });
  if (made.outcome !== "ok") throw new Error("fixture expects a draft");
  return made.draft;
}

it("同组成员、管理员和旧库使用独立数据；草稿可跨连接重开，旧规则列表、总表和定时不变", () => {
  const app = fixture();
  const legacy = persistRule(app, {
    name: "合成公共规则", description: "合成值班队列", enabled: true, judge: "code",
    trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "合成" }, actions: [{ type: "notify" }],
  }, "user", "owner").rule;
  const oldRules = listRules(app);
  const oldSchedules = all(app.db, "select id from schedules order by id");
  const group = "oc_fixture_shared_intake";
  for (const userId of [alice, bob]) {
    linkIdentity(app, userId, "lark", "ou_fixture_" + userId);
    run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", group, userId, "2026-01-01T00:00:00.000Z");
    expect(readerChats(app, userId, { fresh: true }).has(group)).toBe(true);
  }
  const a = created(app), b = created(app, bob);
  for (const [userId, foreign] of [[alice, b.id], [bob, a.id]]) {
    expect(personalRuleDraft(app, actor(userId), { op: "read", ruleId: foreign })).toEqual({ outcome: "not-found" });
    expect(personalRuleDraft(app, actor(userId), { op: "update", ruleId: foreign, revision: 1, draft })).toEqual({ outcome: "not-found" });
    expect(personalRuleDraft(app, actor(userId), { op: "delete", ruleId: foreign, revision: 1 })).toEqual({ outcome: "not-found" });
  }
  // Same textual ID on two scopes: the primary key and every query must still keep them separate.
  run(app.db, "update personal_rule_drafts set id=? where id=? and personal_owner_id=?", a.id, b.id, bob);
  grant(app, admin);
  for (const userId of [alice, bob, admin]) expect(can(app, userId, "space.read", team)).toBe(true);
  expect(personalRuleDraft(app, actor(admin), { op: "read", ruleId: a.id })).toEqual({ outcome: "not-found" });
  expect(personalRuleDraft(app, actor("owner"), { op: "read", ruleId: a.id })).toEqual({ outcome: "blocked" });
  for (const op of ["read", "update", "delete"] as const) {
    const withId = (ruleId: string) => op === "read" ? { op, ruleId }
      : op === "update" ? { op, ruleId, revision: 1, draft } : { op, ruleId, revision: 1 };
    expect(personalRuleDraft(app, actor(alice), withId(legacy.id))).toEqual({ outcome: "not-found" });
    expect(personalRuleDraft(app, actor(admin), withId(a.id))).toEqual({ outcome: "not-found" });
  }
  expect(personalRuleDraft(app, actor(alice), {
    op: "update", ruleId: a.id, revision: 1, draft: { ...draft, ownerId: bob },
  })).toEqual({ outcome: "invalid" });
  expect(personalRuleDraft(app, actor(alice), { op: "create", draft: { ...draft, enabled: true } })).toEqual({ outcome: "invalid" });

  const other = App.open(app.home);
  try {
    const changed = { ...draft, description: "甲的合成修订" };
    expect(personalRuleDraft(other, actor(alice), { op: "update", ruleId: a.id, revision: 1, draft: changed }))
      .toEqual({ outcome: "ok", draft: { id: a.id, ...changed, revision: 2 } });
    expect(personalRuleDraft(other, actor(bob), { op: "read", ruleId: a.id }))
      .toEqual({ outcome: "ok", draft: { ...b, id: a.id } });
    expect(personalRuleDraft(other, actor(bob), { op: "delete", ruleId: a.id, revision: 1 })).toEqual({ outcome: "deleted" });
  } finally { other.db.close(); }
  expect(personalRuleDraft(app, actor(alice), { op: "read", ruleId: a.id })).toMatchObject({ outcome: "ok", draft: { revision: 2 } });
  expect(personalRuleDraft(app, actor(bob), { op: "read", ruleId: a.id })).toEqual({ outcome: "not-found" });
  expect(listRules(app)).toEqual(oldRules);
  expect(all(app.db, "select id from schedules order by id")).toEqual(oldSchedules);
});

it("复用同一个请求主体也会重新检查本机授权和停用；两种撤回均不会改动或删除曾保存的草稿", () => {
  const app = fixture();
  const a = created(app);
  const sameActor = actor(alice);
  run(app.db, "update personal_rule_storage_grants set allowed=0 where personal_owner_id=?", alice);
  expect(personalRuleDraft(app, sameActor, { op: "read", ruleId: a.id })).toEqual({ outcome: "blocked" });
  expect(personalRuleDraft(app, sameActor, { op: "delete", ruleId: a.id, revision: 1 })).toEqual({ outcome: "blocked" });
  run(app.db, "update personal_rule_storage_grants set allowed=1 where personal_owner_id=?", alice);
  expect(personalRuleDraft(app, sameActor, { op: "read", ruleId: a.id })).toEqual({ outcome: "ok", draft: a });
  updateUser(app, alice, { disabled: true });
  expect(personalRuleDraft(app, sameActor, { op: "update", ruleId: a.id, revision: 1, draft })).toEqual({ outcome: "blocked" });
  expect(personalRuleDraft(app, sameActor, { op: "create", draft })).toEqual({ outcome: "blocked" });
  expect(one(app.db, "select revision from personal_rule_drafts where id=? and personal_owner_id=?", a.id, alice)).toEqual({ revision: 1 });
});

function worker(app: App, control: Int32Array, request: unknown, project?: { id: string; sessionHash: string }) {
  const job = new Worker(new URL("./draft-worker.ts", import.meta.url), {
    workerData: { home: app.home, userId: alice, request, project, signal: control.buffer },
  });
  workers.push(job);
  const wait = <T,>(kind: string) => new Promise<T>((resolve, reject) => {
    job.on("message", message => { if (message.kind === kind) resolve(message); });
    job.once("error", reject);
    job.once("exit", code => reject(new Error(`fixture worker exited: ${code}`)));
  });
  const ready = wait<{ pid: number | null }>("ready");
  const done = wait<{ result: PersonalRuleDraftResult }>("result").then(m => m.result);
  void done.catch(() => {});
  return { ready, done };
}
function start(control: Int32Array) {
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0);
}

it("两条独立连接并发编辑同一修订时只有一个提交，过期的删除也不能覆盖新稿", async () => {
  const app = fixture();
  const a = created(app);
  const control = seat();
  const update = { op: "update", ruleId: a.id, revision: 1, draft };
  const p = worker(app, control, update);
  const q = worker(app, control, { ...update, draft: { ...draft, description: "另一份合成改动" } });
  await Promise.all([p.ready, q.ready]);
  start(control);
  const outcomes = await Promise.all([p.done, q.done]);
  expect(outcomes.map(x => x.outcome).sort()).toEqual(["conflict", "ok"]);
  const winner = outcomes.find(x => x.outcome === "ok");
  expect(personalRuleDraft(app, actor(alice), { op: "read", ruleId: a.id })).toEqual(winner);
  expect(personalRuleDraft(app, actor(alice), { op: "delete", ruleId: a.id, revision: 1 })).toEqual({ outcome: "conflict" });
});

it.each(["grant", "account", "project-seat", "session"] as const)("已经开始的 %s 撤回和另一连接的写入一致排序", async (kind) => {
  const app = fixture();
  const session = createSession(app, alice, { via: "synthetic" });
  const auth = { userId: alice, via: "session" as const, restricted: false, sessionHash: session.idHash };
  const made = personalProjectDraft(app, auth, team, { op: "create", draft });
  if (made.outcome !== "ok") throw Error("fixture expects a private project draft");
  const a = made.draft;
  const control = seat();
  const p = worker(app, control, { op: "update", ruleId: a.id, revision: 1, draft }, { id: team, sessionHash: session.idHash });
  const { pid } = await p.ready;
  const postgres = dbBackend(app.db) === "postgres";
  tx(app.db, () => {
    if (kind === "grant") run(app.db, "update personal_rule_storage_grants set allowed=0 where personal_owner_id=?", alice);
    else if (kind === "project-seat") run(app.db, "delete from space_members where space_id=? and user_id=?", team, alice);
    else if (kind === "session") run(app.db, "delete from auth_sessions where id_hash=?", session.idHash);
    else run(app.db, "update users set disabled_at=? where id=?", "2026-01-01T00:00:00.000Z", alice);
    // Begin the writer while the revoked row is still uncommitted on this connection.
    start(control);
    if (Atomics.load(control, 1) === 0) expect(Atomics.wait(control, 1, 0, 2500)).not.toBe("timed-out");
    if (postgres) {
      const until = Date.now() + 2500;
      let blocked = false;
      while (!blocked && Date.now() < until) {
        blocked = Number(one<{ n: number }>(app.db, "select cardinality(pg_blocking_pids(?)) n", pid)?.n) > 0;
        if (!blocked) Atomics.wait(control, 1, 1, 5);
      }
      expect(blocked).toBe(true);
    } else expect(Atomics.wait(control, 1, 1, 100)).toBe("timed-out");
  }, { mode: postgres ? "deferred" : "immediate" });
  expect(await p.done).toEqual({ outcome: "blocked" });
  expect(one(app.db, "select revision from personal_rule_drafts where id=? and personal_owner_id=?", a.id, alice)).toEqual({ revision: 1 });
});
