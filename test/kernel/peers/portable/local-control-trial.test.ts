import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { App } from "../../../../src/core/app.ts";
import { all, exec, one, openSqliteFile, run, setKv } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { DECISION_PILOT_SCHEMA } from "../../../../src/kernel/agent/ai/pilot-registry-schema.ts";
import { decisionPilotRegistry } from "../../../../src/kernel/agent/ai/pilot-registry.ts";
import { assertNoLocalControlSchema, assertTrialOverwriteLeavesLocalControlsAlone, stageLocalControlFreeSqlite } from "./local-control-trial.ts";
import { snapshotScript } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { overwriteLocal } from "../../../../src/kernel/peers/pull.ts";
import { PERSONAL_RULE_DRAFT_TRIAL_DDL } from "../../../../src/loops/rules/personal/draft-schema.ts";
import { personalRuleDraft } from "../../../../src/loops/rules/personal/draft-store.ts";
import { persistRule } from "../../../../src/loops/rules/store.ts";
import { sqliteTestApp } from "../../../helpers.ts";

const userId = "fixture-snapshot-member";
const privateDraft = "SYNTHETIC_PRIVATE_DRAFT_REFERENCE_49731";
const ordinaryText = "SYNTHETIC_ORDINARY_SOURCE_81103 合成值班规则";
const localControlCount = ["personal_rule_drafts", "personal_rule_storage_grants", "decision_pilot_roots", "decision_pilot_approvals", "decision_pilot_bindings"];
const ref = (n: number) => `7a555555-2296-4800-8000-${String(n).padStart(12, "0")}`;
const at = 1798000000000;
const privateCanaries = [privateDraft, ref(3), ref(8), ref(9), ref(15), ref(16)];
const roots: string[] = [];
const apps = new Set<App>();
const dbFile = (home: string) => join(home, "omem.db");
afterEach(() => {
  for (const a of apps) a.db.close();
  apps.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "omem-portable-fixture-"));
  roots.push(root);
  return root;
}
function appAt(root: string, name: string) {
  const home = join(root, name);
  mkdirSync(home);
  const app = sqliteTestApp(home);
  apps.add(app);
  return app;
}
function close(app: App) { app.db.close(); apps.delete(app); }
function snapshotAt(root: string, sourceHome: string, strip: boolean) {
  const path = mkdtempSync(join(root, "out-"));
  // No network and no repository, file or library members; test exactly the generated raw SQLite file.
  execFileSync(process.execPath, ["--no-warnings", "-e", snapshotScript, sourceHome, path, JSON.stringify({ parts: [], strip })]);
  return path;
}
function guardedTrialOverwrite(localHome: string, candidateHome: string) {
  assertTrialOverwriteLeavesLocalControlsAlone(dbFile(candidateHome), dbFile(localHome));
  return overwriteLocal(localHome, candidateHome);
}
function observed<T>(file: string, f: (db: App["db"]) => T): T {
  const db = openSqliteFile(file, { readOnly: true });
  try { return f(db); } finally { db.close(); }
}
function installSyntheticLocalControls(app: App) {
  exec(app.db, PERSONAL_RULE_DRAFT_TRIAL_DDL);
  exec(app.db, DECISION_PILOT_SCHEMA);
  createUser(app, { id: userId, name: "合成成员" });
  run(app.db, "insert into personal_rule_storage_grants(personal_owner_id,allowed) values(?,1)", userId);
  expect(personalRuleDraft(app, { userId }, { op: "create", draft: { name: "合成私人草稿", description: privateDraft } }))
    .toMatchObject({ outcome: "ok" });
  const registry = decisionPilotRegistry(app.db, { id: "scheduled-heartbeat-prefilter" }, () => at);
  expect(registry.installBinding({
    instanceId: ref(1), bindingId: ref(2), connectionKind: "instance-provider-key", connectionRef: ref(3), connectionVersion: ref(4),
    routeRef: ref(5), routeVersion: ref(6), issuer: "ark", quotaKind: "project", quotaAccountRef: ref(7), accountProofRef: ref(8), until: at + 5000,
  })).toBe(true);
  expect(registry.installApproval({
    instanceId: ref(1), bindingId: ref(2), approvalId: ref(9), payerRef: ref(10), beneficiaryRef: ref(11), senderRef: ref(12),
    resourceRef: ref(13), scopeGrantRef: ref(14), fundingProofRef: ref(15), until: at + 4000,
  })).toBe(true);
  expect(registry.register({ instanceId: ref(1), bindingId: ref(2), approvalId: ref(9), occurrenceRef: ref(16), deadline: at + 3000 }))
    .toMatchObject({ state: "registered" });
}
function assertCleanFile(file: string) {
  assertNoLocalControlSchema(file);
  observed(file, db => {
    const tables = all<{ name: string }>(db, "select name from sqlite_schema where type='table'").map(row => row.name);
    expect(localControlCount.every(name => !tables.includes(name))).toBe(true);
  });
  const bytes = readFileSync(file);
  for (const canary of privateCanaries) expect(bytes.includes(Buffer.from(canary))).toBe(false);
}

it("同一干净物理输入可生成精简与整包，两份 raw SQLite 都没有草稿、许可和 A5 引用，普通数据仍在", () => {
  const root = fixtureRoot(), remote = appAt(root, "device-a");
  const source = upsertSource(remote, { spaceId: "personal", uri: "note:fixture-ordinary", kind: "note", title: "合成普通材料", text: ordinaryText });
  installSyntheticLocalControls(remote);
  const sourceFiles = [dbFile(remote.home), dbFile(remote.home) + "-wal"].filter(existsSync).map(file => readFileSync(file));
  for (const canary of privateCanaries) expect(sourceFiles.some(bytes => bytes.includes(Buffer.from(canary)))).toBe(true);
  const staged = stageLocalControlFreeSqlite(dbFile(remote.home), root);
  try {
    expect(readdirSync(dirname(staged.home))).toEqual(["portable"]);
    assertCleanFile(dbFile(staged.home));
    for (const strip of [true, false]) {
      const file = dbFile(snapshotAt(root, staged.home, strip));
      assertCleanFile(file);
      observed(file, db => {
        expect(one(db, "select text from sources where id=?", source.id)).toEqual({ text: ordinaryText });
        const chunkCount = Number(one<{ n: number }>(db, "select count(*) n from chunks where source_id=?", source.id)?.n);
        if (strip) expect(chunkCount).toBe(0);
        else expect(chunkCount).toBeGreaterThan(0);
      });
    }
    expect(one(remote.db, "select description from personal_rule_drafts where personal_owner_id=?", userId)).toEqual({ description: privateDraft });
    expect(one(remote.db, "select id from decision_pilot_approvals where id=?", ref(9))).toEqual({ id: ref(9) });
  } finally { staged.dispose(); }
});

it("覆盖前拒绝带本机对象的候选，普通旧版能通过，干净整包覆盖仍按旧规则停用逻辑且不导入许可", () => {
  const root = fixtureRoot(), remote = appAt(root, "device-a"), local = appAt(root, "device-b");
  installSyntheticLocalControls(remote);
  const publicRule = persistRule(remote, { name: "合成公共规则", description: "原规则仍可恢复", enabled: true, judge: "code",
    trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "合成" }, actions: [{ type: "notify" }],
  }, "user", "owner").rule;
  setKv(local.db, "fixture-local-setting", "保留这台假设备设置");
  setKv(remote.db, "fixture-local-setting", "另一台的设置不能覆盖本机");
  writeFileSync(join(local.home, "config.json"), JSON.stringify({ port: 5547 }));
  const ordinaryOld = snapshotAt(root, local.home, false);
  rmSync(join(ordinaryOld, "pull-manifest.json")); // The old manifest-less case also uses the byte-level check.
  expect(() => assertNoLocalControlSchema(dbFile(ordinaryOld))).not.toThrow();
  // Model an incoming catalog that is not eligible. Never generate the old transport from this file.
  expect(() => guardedTrialOverwrite(local.home, remote.home)).toThrow(/本机记录结构/);
  expect(one(local.db, "select value from kv where key=?", "fixture-local-setting")).toEqual({ value: "保留这台假设备设置" });
  expect(one(local.db, "select id from rules where id=?", publicRule.id)).toBeUndefined();

  const staged = stageLocalControlFreeSqlite(dbFile(remote.home), root);
  try {
    const candidate = snapshotAt(root, staged.home, false);
    assertCleanFile(dbFile(candidate));
    rmSync(join(candidate, "pull-manifest.json"));
    const localHome = local.home;
    close(local);
    guardedTrialOverwrite(localHome, candidate);
    assertCleanFile(dbFile(localHome));
    const restored = App.open(localHome);
    apps.add(restored);
    expect(restored.config.port).toBe(5547);
    expect(one(restored.db, "select value from kv where key=?", "fixture-local-setting")).toEqual({ value: "保留这台假设备设置" });
    expect(one(restored.db, "select name,enabled from rules where id=?", publicRule.id)).toEqual({ name: "合成公共规则", enabled: 0 });
  } finally { staged.dispose(); }
});

it("干净收件也不能覆盖已有本机草稿、许可和批准，不碰目标文件与本机记录", () => {
  const root = fixtureRoot(), remote = appAt(root, "ordinary-sender"), local = appAt(root, "private-receiver");
  upsertSource(remote, { spaceId: "personal", uri: "note:ordinary-sender-doc", kind: "note", title: "合成源", text: ordinaryText });
  installSyntheticLocalControls(local);
  const candidate = snapshotAt(root, remote.home, false);
  assertCleanFile(dbFile(candidate));
  const before = readdirSync(root).sort();
  const localFiles = [dbFile(local.home), dbFile(local.home) + "-wal"];
  const originalBytes = localFiles.map(file => existsSync(file) ? readFileSync(file) : null);
  expect(() => guardedTrialOverwrite(local.home, candidate)).toThrow(/私人记录，未覆盖/);
  expect(readdirSync(root).sort()).toEqual(before);
  for (const [i, file] of localFiles.entries()) {
    const original = originalBytes[i];
    expect(original ? existsSync(file) && readFileSync(file).equals(original) : !existsSync(file)).toBe(true);
  }
  expect(one(local.db, "select description from personal_rule_drafts where personal_owner_id=?", userId)).toEqual({ description: privateDraft });
  expect(one(local.db, "select allowed from personal_rule_storage_grants where personal_owner_id=?", userId)).toEqual({ allowed: 1 });
  expect(one(local.db, "select id from decision_pilot_approvals where id=?", ref(9))).toEqual({ id: ref(9) });
  expect(one(local.db, "select id from sources where uri=?", "note:ordinary-sender-doc")).toBeUndefined();
});

it("发现未声明的普通结构依赖时不猜修复，失败不留下任何用来打包的临时库", () => {
  const root = fixtureRoot(), remote = appAt(root, "fixture-dependent");
  exec(remote.db, PERSONAL_RULE_DRAFT_TRIAL_DDL);
  expect(() => assertNoLocalControlSchema(dbFile(remote.home))).toThrow(/本机记录结构/); // Empty private tables are nonportable too.
  exec(remote.db, "create table fixture_rule_metadata (owner text, draft text, foreign key(owner,draft) references personal_rule_drafts(personal_owner_id,id))");
  expect(() => stageLocalControlFreeSqlite(dbFile(remote.home), root)).toThrow(/结构依赖本机记录/);
  expect(readdirSync(root)).toEqual(["fixture-dependent"]);
  expect(existsSync(dbFile(remote.home))).toBe(true);
});
