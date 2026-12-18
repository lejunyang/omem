import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, exec, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { listRules, persistRule } from "../../../src/loops/rules/store.ts";
import { checkPersonalRuleOwnership, storedRuleOwnership } from "../../../src/loops/rules/personal/ownership.ts";

type App = ReturnType<typeof testApp>;
const apps: App[] = [];
const alice = "fixture-rule-alice", bob = "fixture-rule-bob", team = "fixture-intake-team";
const admitted = (userId: string) => ({ userId, manageOwnRules: "allowed" as const });
afterEach(() => {
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
function fixture() {
  const app = testApp();
  apps.push(app);
  createSpace(app, { id: team, name: "合成协作空间", kind: "project" });
  for (const userId of [alice, bob]) {
    createUser(app, { id: userId, name: userId, role: "member" });
    addMember(app, team, userId, "editor");
  }
  return app;
}

it("个人规则创建只接受已核实的成员主体，不接收归属、创建者、空间或他人身份参数", () => {
  const app = fixture();
  const read = vi.fn(() => undefined);
  expect(checkPersonalRuleOwnership(app, admitted(alice), { op: "create" }, read))
    .toEqual({ outcome: "create", ownership: { personal_owner_id: alice } });
  for (const fields of [
    { personal_owner_id: bob }, { personalOwnerId: null }, { ownerId: bob },
    { createdBy: "user" }, { userId: bob }, { spaceId: team }, { ruleId: "saved-id" },
  ]) expect(checkPersonalRuleOwnership(app, admitted(alice), { op: "create", ...fields }, read)).toEqual({ outcome: "invalid" });
  expect(read).not.toHaveBeenCalled();
});

it("同一空间两人成员互不可读、改、删；查询和更新按规则与主人双键，成员本人不能转让", () => {
  const app = fixture();
  expect([alice, bob].map(userId => can(app, userId, "space.read", team))).toEqual([true, true]);
  // A scratch table, not the production rules table; nothing can load these as executable rules.
  exec(app.db, "create table fixture_personal_rule (id text primary key, personal_owner_id text not null, space_id text not null, created_by text not null, description text not null)");
  for (const name of [alice, bob]) {
    const checked = checkPersonalRuleOwnership(app, admitted(name), { op: "create" }, () => undefined);
    if (checked.outcome !== "create") throw new Error("fixture expects a creation owner");
    run(app.db, "insert into fixture_personal_rule values(?,?,?,?,?)", name + "-rule", checked.ownership.personal_owner_id, team, "user", "合成规则");
  }
  const read = ({ ruleId, ownerId }: { ruleId: string; ownerId: string }) =>
    one<{ id: string; personal_owner_id: string }>(app.db,
      "select id,personal_owner_id from fixture_personal_rule where id=? and personal_owner_id=?", ruleId, ownerId);
  for (const op of ["read", "update", "delete"] as const) {
    for (const [mine, theirs] of [[alice, bob], [bob, alice]]) {
      expect(checkPersonalRuleOwnership(app, admitted(mine), { op, ruleId: mine + "-rule" }, read))
        .toEqual({ outcome: op, selector: { ruleId: mine + "-rule", ownerId: mine } });
      for (const ruleId of [theirs + "-rule", "fixture-missing-rule"])
        expect(checkPersonalRuleOwnership(app, admitted(mine), { op, ruleId }, read)).toEqual({ outcome: "not-found" });
    }
  }
  const admin = createUser(app, { id: "fixture-rule-admin", name: "合成管理员", role: "admin" }).id;
  addMember(app, team, admin, "manager");
  for (const userId of ["owner", admin]) expect(checkPersonalRuleOwnership(app, admitted(userId),
    { op: "read", ruleId: alice + "-rule" }, read)).toEqual({ outcome: "not-found" });
  expect(checkPersonalRuleOwnership(app, admitted(alice), { op: "update", ruleId: alice + "-rule", ownerId: bob }, read))
    .toEqual({ outcome: "invalid" });
  const update = checkPersonalRuleOwnership(app, admitted(alice), { op: "update", ruleId: alice + "-rule" }, read);
  if (update.outcome !== "update") throw new Error("fixture expects a scoped edit");
  expect(Object.isFrozen(update.selector)).toBe(true);
  expect(Number(run(app.db, "update fixture_personal_rule set description=? where id=? and personal_owner_id=?",
    "合成修订", update.selector.ruleId, update.selector.ownerId).changes)).toBe(1);
  expect(all(app.db, "select personal_owner_id,description from fixture_personal_rule order by id")).toEqual([
    { personal_owner_id: alice, description: "合成修订" }, { personal_owner_id: bob, description: "合成规则" },
  ]);
  // Guard against a broken adapter that forgets part of its selector or omits the owner column.
  expect(checkPersonalRuleOwnership(app, admitted(alice), { op: "read", ruleId: alice + "-rule" },
    () => ({ id: alice + "-rule", personal_owner_id: bob }))).toEqual({ outcome: "not-found" });
  expect(checkPersonalRuleOwnership(app, admitted(alice), { op: "read", ruleId: alice + "-rule" },
    () => ({ id: alice + "-rule" }))).toEqual({ outcome: "not-found" });
});

it("身份下线时不再给出读取选择或创建归属；未知能力、待批准、服务身份和访客不进入查询", () => {
  const app = fixture();
  createUser(app, { id: "fixture-rule-pending", name: "待批准", status: "pending" });
  createUser(app, { id: "fixture-rule-service", name: "服务身份" });
  run(app.db, "update users set kind='service' where id=?", "fixture-rule-service");
  const read = vi.fn(() => undefined);
  updateUser(app, alice, { disabled: true });
  for (const actor of [
    null, admitted(alice), admitted("fixture-rule-pending"), admitted("fixture-rule-service"), admitted("fixture-unregistered"),
    { userId: bob, manageOwnRules: "denied" as const }, { userId: bob, manageOwnRules: "unknown" as const },
  ]) {
    expect(checkPersonalRuleOwnership(app, actor, { op: "create" }, read)).toEqual({ outcome: "blocked" });
    expect(checkPersonalRuleOwnership(app, actor, { op: "read", ruleId: "fixture-rule" }, read)).toEqual({ outcome: "blocked" });
  }
  expect(read).not.toHaveBeenCalled();
});

it("旧全库、团队与个人空间的规则不按创建方式或空间回填，隔离试加可空列也保持原行为", () => {
  const app = fixture();
  const rule = { description: "合成咨询队列", enabled: true, trigger: { event: "message" as const },
    judge: "code" as const, conditions: { field: "message.text", op: "contains" as const, value: "合成" },
    actions: [{ type: "notify" as const }] };
  const global = persistRule(app, { ...rule, name: "全库" }, "user", "owner");
  const scoped = persistRule(app, { ...rule, name: "共享待批准", spaceId: team }, "user", alice);
  const personalSpace = persistRule(app, { ...rule, name: "个人空间里的旧规则", spaceId: personalSpaceId(alice) }, "agent", alice);
  expect([global.rule.enabled, scoped.rule.enabled, personalSpace.rule.enabled]).toEqual([true, false, false]);
  expect([scoped.needsOwnerConfirmation, personalSpace.needsOwnerConfirmation]).toEqual([true, true]);
  const before = listRules(app);
  const oldColumns = all<{ id: string; created_by: string; space_id: string | null }>(app.db, "select id,created_by,space_id from rules order by id");
  expect(oldColumns.map(stored => storedRuleOwnership(stored))).toEqual(before.map(() => ({ kind: "unknown" })));
  // Compatibility trial only. No registered migration and no personal records in the fixture's rules table.
  exec(app.db, "alter table rules add column personal_owner_id text references users(id)");
  const rows = all<{ id: string; created_by: string; space_id: string | null; personal_owner_id: string | null }>(app.db,
    "select id,created_by,space_id,personal_owner_id from rules order by id");
  expect(rows.map(({ personal_owner_id: _owner, ...r }) => r)).toEqual(oldColumns);
  expect(rows.map(storedRuleOwnership)).toEqual(before.map(() => ({ kind: "legacy" })));
  expect(listRules(app)).toEqual(before);
  expect(listRules(app, { enabledOnly: true }).map(r => r.id)).toEqual([global.rule.id]);
  for (const row of rows) expect(checkPersonalRuleOwnership(app, admitted(alice), { op: "update", ruleId: row.id }, () => row))
    .toEqual({ outcome: "not-found" });
  expect(storedRuleOwnership({ personal_owner_id: "" })).toEqual({ kind: "unknown" });
});
