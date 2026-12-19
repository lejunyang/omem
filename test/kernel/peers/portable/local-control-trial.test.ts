import { PERSONAL_RULE_LOCAL_DIR } from "../../../../src/core/local-state-paths.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { App } from "../../../../src/core/app.ts";
import { all, exec, one, openSqliteFile, run, setKv, tx } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { DECISION_PILOT_SCHEMA } from "../../../../src/kernel/agent/ai/pilot-registry-schema.ts";
import { decisionPilotRegistry } from "../../../../src/kernel/agent/ai/pilot-registry.ts";
import { assertNoLocalControlSchema, assertTrialOverwriteLeavesLocalControlsAlone, stageLocalControlFreeSqlite } from "./local-control-trial.ts";
import { snapshotScript } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { mergeLibrary, overwriteLocal } from "../../../../src/kernel/peers/pull.ts";
import { buildSnapshot, fetchPeer } from "../../../../src/kernel/peers/pull-transfer.ts";
import { assertIncomingPortableDb } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { bindHostVerifiedPortableV2, portableScope } from "../../../../src/kernel/peers/portable/source-gate.ts";
import { verifyPortableSqlitePackage } from "../../../../src/kernel/peers/portable/package-proof.ts";
import { PERSONAL_RULE_DRAFT_TRIAL_DDL } from "../../../../src/loops/rules/personal/draft-schema.ts";
import { personalRuleDraft } from "../../../../src/loops/rules/personal/draft-store.ts";
import { persistRule } from "../../../../src/loops/rules/store.ts";
import { sqliteTestApp } from "../../../helpers.ts";

const userId = "fixture-snapshot-member";
const privateDraft = "SYNTHETIC_PRIVATE_DRAFT_REFERENCE_49731";
const ordinaryText = "SYNTHETIC_ORDINARY_SOURCE_81103 合成值班规则";
const localControlCount = ["personal_rule_drafts", "personal_rule_storage_grants", "decision_pilot_roots", "decision_pilot_approvals", "decision_pilot_bindings", "decision_pilot_balances", "decision_pilot_claims"];
const ref = (n: number) => `7a555555-2296-4800-8000-${String(n).padStart(12, "0")}`;
const at = 1798000000000;
const privateCanaries = [privateDraft, ref(3), ref(8), ref(9), ref(15), ref(16)];
const a6Canary = "SYNTHETIC_LOCAL_BUDGET_PAYER_REFERENCE_29173";
function syntheticA6(app: App, populate: boolean) {
  // Same private class and FK order as A6, without registering its runtime.
  exec(app.db, `create table decision_pilot_balances(id text primary key);
    create table decision_pilot_claims(id text primary key, instance_id text, root_id text,
      foreign key(instance_id,root_id) references decision_pilot_roots(instance_id,id))`);
  if (populate) {
    run(app.db, "insert into decision_pilot_balances values(?)", a6Canary);
    run(app.db, "insert into decision_pilot_claims select ?,instance_id,id from decision_pilot_roots", a6Canary + "_CLAIM");
  }
}
const roots: string[] = [];
const apps = new Set<App>();
const dbFile = (home: string) => join(home, "omem.db");
afterEach(() => {
  for (const a of apps) if (a.db.isOpen) a.db.close();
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
  for (const canary of [...privateCanaries, a6Canary]) expect(bytes.includes(Buffer.from(canary))).toBe(false);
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
  expect(() => overwriteLocal(local.home, remote.home)).toThrow(/不可携带的本机记录/);
  expect(() => mergeLibrary(local, remote.home)).toThrow(/不可携带的本机记录/);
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
  expect(() => overwriteLocal(local.home, candidate)).toThrow(/私人记录，未覆盖/);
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

it.each([true, false])("生产共用脚本直接生成干净的数据库包：strip=%s，不需要试验副本", async strip => {
  const root = fixtureRoot(), remote = appAt(root, "protected-remote");
  installSyntheticLocalControls(remote);
  syntheticA6(remote, true);
  const ordinary = upsertSource(remote, { spaceId: "personal", uri: "note:last-commit", kind: "note", title: "最后一条普通材料", text: ordinaryText });
  // The regular generator now protects snapshots even when the receiver still expects version 1.
  const legacy = await buildSnapshot(remote, { parts: [], strip }, root);
  assertCleanFile(dbFile(legacy.dir));
  expect(observed(dbFile(legacy.dir), db => one(db, "select text from sources where id=?", ordinary.id))).toEqual({ text: ordinaryText });
  const selection = { parts: [], strip, portableV2: true, dryRun: false };
  const built = await buildSnapshot(remote, selection, root);
  const scope = portableScope(selection)!;
  assertCleanFile(dbFile(built.dir));
  await verifyPortableSqlitePackage(built.dir, scope);
  expect(observed(dbFile(built.dir), db => one(db, "select text from sources where id=?", ordinary.id))).toEqual({ text: ordinaryText });
  expect(one(remote.db, "select description from personal_rule_drafts where personal_owner_id=?", userId)).toEqual({ description: privateDraft });
});

it("已证明本机适配器的结果仍需可信 v2 范围与物理摘要；旧清单、空私表、不同模式都不给接收", async () => {
  const root = fixtureRoot(), remote = appAt(root, "v2-package-source"), local = appAt(root, "v2-package-consumer");
  const first = "2026-01-01T00:00:00.000Z", next = "2026-01-02T00:00:00.000Z";
  const before = upsertSource(remote, { spaceId: "personal", uri: "note:old", kind: "note", title: "增量前", text: "旧普通内容" });
  const after = upsertSource(remote, { spaceId: "personal", uri: "note:new", kind: "note", title: "增量后", text: ordinaryText });
  run(remote.db, "update sources set updated_at=? where id=?", first, before.id);
  run(remote.db, "update sources set updated_at=? where id=?", next, after.id);
  const selection = { parts: [], strip: true, since: first };
  const scope = portableScope(selection)!;
  const built = await buildSnapshot(remote, { ...selection, portableV2: true }, root);
  expect(observed(dbFile(built.dir), db => all(db, "select id from sources order by id"))).toEqual([{ id: after.id }]);
  const manifestPath = join(built.dir, "pull-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  expect(manifest.version).toBe(2);
  const target = { transport: "http", peerId: "fixture-source" } as const;
  const identity = { transport: "http", origin: "https://fixture.example.invalid", peerIdentity: "fixture-id" } as const;
  const fetched = { dbDir: built.dir, libraryDir: join(built.dir, "library"), filesDir: join(built.dir, "files"), fetchedFiles: [], parts: [] };
  const ticket = bindHostVerifiedPortableV2(local, { target, identity, selection, verifiedBy: "http-source-prepared",
    fetchV2Only: async () => fetched });
  const fetch = () => fetchPeer(local, target.peerId, { selection, portableV2: { expectedIdentity: identity, ticket } });
  await expect(fetch()).resolves.toEqual(fetched);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: 1 }));
  await expect(fetch()).rejects.toThrow(/范围或内容/);
  expect(() => mergeLibrary(local, built.dir)).toThrow(/不支持的拉取快照版本/);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await expect(verifyPortableSqlitePackage(built.dir, { ...scope, strip: false })).rejects.toThrow(/范围或内容/);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, portableV2: { ...manifest.portableV2, sha256: "0".repeat(64) } }));
  await expect(fetch()).rejects.toThrow(/范围或内容/);
  rmSync(manifestPath);
  await expect(fetch()).rejects.toThrow(/范围或内容/);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  expect(() => overwriteLocal(local.home, built.dir)).toThrow(/不能覆盖整库/);
  const preview = await buildSnapshot(remote, { ...selection, portableV2: true, dryRun: true }, root);
  expect(() => mergeLibrary(local, preview.dir)).toThrow(/预览包不能写入/);
  expect(one(local.db, "select id from sources where id=?", after.id)).toBeUndefined();
  expect(() => mergeLibrary(local, preview.dir, { dryRun: true })).not.toThrow();
  expect(one(local.db, "select id from sources where id=?", after.id)).toBeUndefined();
  expect(() => mergeLibrary(local, built.dir)).not.toThrow();
  expect(one(local.db, "select id from sources where id=?", after.id)).toEqual({ id: after.id });
  await expect(buildSnapshot(remote, { parts: ["library"], portableV2: true }, root)).rejects.toThrow(/仅支持/);
  exec(remote.db, PERSONAL_RULE_DRAFT_TRIAL_DDL);
  expect(() => assertIncomingPortableDb(remote.home)).toThrow(/不可携带/);
});

it.each([true, false])("生产快照在未提交写入期间取已提交的一致 SQLite 视图：strip=%s", strip => {
  const root = fixtureRoot(), remote = appAt(root, "commit-boundary");
  const original = upsertSource(remote, { spaceId: "personal", uri: "note:consistent", kind: "note", title: "合成普通数据", text: ordinaryText });
  exec(remote.db, PERSONAL_RULE_DRAFT_TRIAL_DDL); // Empty private schema is not portable either.
  let exported!: string;
  tx(remote.db, () => {
    run(remote.db, "update sources set text=? where id=?", "尚未提交的合成内容", original.id);
    exported = snapshotAt(root, remote.home, strip);
  });
  assertCleanFile(dbFile(exported));
  expect(observed(dbFile(exported), db => one(db, "select text from sources where id=?", original.id)))
    .toEqual({ text: ordinaryText });
  expect(one(remote.db, "select text from sources where id=?", original.id)).toEqual({ text: "尚未提交的合成内容" });
});


it("只有 A6 本机空表也不能进来件或被整库覆盖", async () => {
  const root = fixtureRoot(), local = appAt(root, "a6-local"), ordinary = appAt(root, "ordinary-v1");
  syntheticA6(local, false);
  expect(() => assertIncomingPortableDb(local.home)).toThrow(/不可携带/);
  expect(() => mergeLibrary(ordinary, local.home)).toThrow(/不可携带/);
  const clean = await buildSnapshot(ordinary, { parts: [] }, root);
  expect(() => overwriteLocal(local.home, clean.dir)).toThrow(/私人记录，未覆盖/);
  expect(one(local.db, "select count(*) n from decision_pilot_balances")).toEqual({ n: 0 });
});


it("本机个人规则侧库不进入精简或全量包，整库覆盖只备份本机旧侧库且从不装入对端侧库", async () => {
  const root = fixtureRoot(), local = appAt(root, "rules-local"), remote = appAt(root, "rules-peer");
  const sidecar = (home: string) => join(home, PERSONAL_RULE_LOCAL_DIR, "state.sqlite");
  for (const [app, marker] of [[local, "fixture-only-local"], [remote, "fixture-only-peer"]] as const) {
    mkdirSync(join(app.home, PERSONAL_RULE_LOCAL_DIR), { recursive: true });
    writeFileSync(sidecar(app.home), marker);
  }
  for (const strip of [true, false]) {
    const built = await buildSnapshot(remote, { parts: [], strip }, root);
    expect(existsSync(sidecar(built.dir))).toBe(false);
    expect(readFileSync(dbFile(built.dir)).includes(Buffer.from("fixture-only-peer"))).toBe(false);
  }
  const fetched = await buildSnapshot(remote, { parts: [] }, root);
  // Even if an unrelated file landed in the fetched directory, overwrite accepts only the defined paths.
  mkdirSync(join(fetched.dir, PERSONAL_RULE_LOCAL_DIR), { recursive: true });
  writeFileSync(sidecar(fetched.dir), "fixture-only-peer");
  local.db.close();
  const backup = overwriteLocal(local.home, fetched.dir);
  expect(existsSync(sidecar(local.home))).toBe(false);
  expect(readFileSync(sidecar(backup), "utf8")).toBe("fixture-only-local");
});
