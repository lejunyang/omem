import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { all, dbBackend, migrations, one, openDb, run, setKv, tx, type Db } from "../../../../src/core/db.ts";
import { DECISION_SEND_MAX_ROWS, DECISION_SEND_RETENTION_MS, pruneDecisionSends, writeDecisionSends } from "../../../../src/kernel/base/diagnostics/decision-send-store.ts";
import { databaseTarget } from "../../../../src/kernel/db/database.ts";
import { v285 } from "../../../../src/kernel/db/migrations/0285.ts";
import { postgresDriver } from "../../../../src/kernel/db/sql-driver/open.ts";
import { migrateSchema } from "../../../../src/kernel/db/sql-driver/schema.ts";
import { audit } from "../../../../src/kernel/identity/permissions.ts";
import { dropFailure, failWrites } from "../../../db-backends.ts";
import { pgMode, testApp } from "../../../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const fixture = () => { const app = testApp(); apps.push(app); return app; };
const count = (db: ReturnType<typeof fixture>["db"]) =>
  Number(one<{ n: number }>(db, "select count(*) n from decision_send_samples")!.n);
const sample = (n: number) => JSON.stringify({ sample: n });
function record(db: Db, n: number, at: number) {
  const key = `sample:${n}`;
  if (writeDecisionSends(db, [{ key, detail: sample(n), at, insert: true }], at))
    return one<{ id: number }>(db, "select id from decision_send_samples where sample_key=?", key)?.id;
}
const update = (db: Db, key: string, detail: string, at: number) => writeDecisionSends(db, [{ key, at, detail, insert: false }], at);

function fill(app: ReturnType<typeof fixture>, n: number, at: number) {
  run(app.db, `with recursive seed(n) as (select 1 union all select n+1 from seed where n<?)
    insert into decision_send_samples(sample_key,at,detail) select cast(n as text), ?, '{}' from seed`, n, at);
}

it("空闲清理与首次计量只移除十天前的专用样本，审计行完整保留", () => {
  const app = fixture(), { db } = app, at = 1_800_000_000_000;
  const expired = at - DECISION_SEND_RETENTION_MS - 1;
  record(db, 1, expired);
  record(db, 2, expired + 1);
  audit(app, "system", "test.security", "fixture");
  const before = all(db, "select * from audit_events");
  expect(count(db)).toBe(2);
  expect(pruneDecisionSends(db, at)).toBe(true); // Same entry as the hourly service maintenance.
  expect(all(db, "select detail from decision_send_samples")).toEqual([{ detail: sample(2) }]);
  update(db, "sample:1", sample(3), at); // An in-flight request cannot resurrect an expired sample.
  expect(count(db)).toBe(1);

  run(db, "insert into decision_send_samples(sample_key,at,detail) values(?,?,?)", "sample:4", expired, sample(4));
  const reject = failWrites(db, "decision_send_samples", "delete", "age prune failed");
  expect(pruneDecisionSends(db, at + 1)).toBe(false);
  expect(record(db, 5, at + 1)).toBeDefined(); // Still within the hard cap.
  dropFailure(db, "decision_send_samples", reject);
  const next = at + 3_600_001;
  expect(record(db, 6, next)).toBeDefined();
  expect(all(db, "select detail from decision_send_samples order by id")).toEqual([{ detail: sample(5) }, { detail: sample(6) }]);
  expect(all(db, "select * from audit_events")).toEqual(before);
});

it("淘汰失败原子放弃新样本；已有事务不被诊断读写污染", () => {
  const app = fixture(), { db } = app, at = Date.now();
  fill(app, DECISION_SEND_MAX_ROWS, at);
  const reject = failWrites(db, "decision_send_samples", "delete", "capacity prune failed");
  expect(record(db, 1, at)).toBeUndefined();
  expect(count(db)).toBe(DECISION_SEND_MAX_ROWS);
  expect(one(db, "select detail from decision_send_samples where id=1")).toEqual({ detail: "{}" });
  dropFailure(db, "decision_send_samples", reject);

  tx(db, () => {
    expect(record(db, 2, at)).toBeUndefined();
    expect(pruneDecisionSends(db, at)).toBe(false);
    expect(update(db, "1", sample(2), at)).toBe(false);
    setKv(db, "fixture", "preserved");
  });
  expect(one(db, "select value from kv where key='fixture'")).toEqual({ value: "preserved" });
  const saved = record(db, 3, at);
  expect(saved).toBeGreaterThan(DECISION_SEND_MAX_ROWS);
  expect(count(db)).toBeLessThanOrEqual(DECISION_SEND_MAX_ROWS);
  expect(one(db, "select detail from decision_send_samples where id=?", saved!)).toEqual({ detail: sample(3) });
  expect(one(db, "select detail from decision_send_samples where id=1")).toBeUndefined();
});

const writer = `
const { parentPort, workerData: f } = require("node:worker_threads");
Promise.all([import(f.db), import(f.store), import(f.core)]).then(([{ openDatabase }, { writeDecisionSends }, { all }]) => {
  const db = openDatabase(f.target.home, f.target);
  const start = new Int32Array(f.gate);
  parentPort.postMessage("ready");
  Atomics.wait(start, 0, 0);
  try {
    const samples = Array.from({ length: 8 }, (_, n) => ({ key: f.lane + ":" + n, detail: JSON.stringify({ lane: f.lane, n }), at: f.at, insert: true }));
    if (!writeDecisionSends(db, samples)) throw Error("fixture batch storage failed");
    parentPort.postMessage(all(db, "select id from decision_send_samples where sample_key like ? order by id", f.lane + ":%").map(x => x.id));
  } finally { db.close(); }
});
`;

it("两个连接抢同一库：每个请求各记一条，并发下始终只保留最新一万条", async () => {
  const app = fixture(), at = Date.now(), gate = new SharedArrayBuffer(4);
  fill(app, DECISION_SEND_MAX_ROWS, at);
  const target = databaseTarget(app);
  const db = new URL("../../../../src/kernel/db/database.ts", import.meta.url).href;
  const store = new URL("../../../../src/kernel/base/diagnostics/decision-send-store.ts", import.meta.url).href;
  const core = new URL("../../../../src/core/db.ts", import.meta.url).href;
  const workers = ["a", "b"].map(lane => new Worker(writer, { eval: true, workerData: { gate, target, at, lane, db, store, core } }));
  try {
    expect((await Promise.all(workers.map(w => once(w, "message")))).flat()).toEqual(["ready", "ready"]);
    const pending = Promise.all(workers.map(w => once(w, "message")));
    const start = new Int32Array(gate);
    Atomics.store(start, 0, 1);
    Atomics.notify(start, 0, workers.length);
    const ids = (await pending).flat(2) as number[];
    expect(new Set(ids).size).toBe(16);
    expect(ids.every(id => Number.isSafeInteger(id) && id > DECISION_SEND_MAX_ROWS)).toBe(true);
    expect(count(app.db)).toBe(DECISION_SEND_MAX_ROWS);
    expect(all(app.db, "select id from decision_send_samples where id > ? order by id", DECISION_SEND_MAX_ROWS))
      .toEqual(ids.sort((a, b) => a - b).map(id => ({ id })));
    expect(one(app.db, "select min(id) n from decision_send_samples")).toEqual({ n: 17 });
  } finally { await Promise.all(workers.map(w => w.terminate())); }
}, 45_000);

it("SQLite 复用空表的 rowid 也不会把迟来的旧响应记到新发送上", () => {
  const { db } = fixture(), at = Date.now();
  const first = record(db, 1, at)!;
  expect(pruneDecisionSends(db, at + DECISION_SEND_RETENTION_MS + 1)).toBe(true);
  const second = record(db, 2, at + DECISION_SEND_RETENTION_MS + 1);
  if (dbBackend(db) === "sqlite") expect(second).toBe(first);
  update(db, "sample:1", "fixture obsolete", at + DECISION_SEND_RETENTION_MS + 1);
  expect(all(db, "select detail from decision_send_samples")).toEqual([{ detail: sample(2) }]);
});

it("按发布迁移就地升级旧的持久库，保留既有真实审计", () => {
  const version = migrations.indexOf(v285[0]) + 1;
  const appendAndCheck = (db: Db, before: unknown[]) => {
    expect(record(db, 1, Date.now())).toBeDefined();
    expect(count(db)).toBe(1);
    expect(all(db, "select * from audit_events")).toEqual(before);
  };
  if (pgMode) {
    const app = fixture();
    audit(app, "system", "test.security", "fixture");
    const before = all(app.db, "select * from audit_events");
    const driver = postgresDriver(app.home, app.config);
    try {
      driver.nativeScript(`drop table decision_send_samples;
        update omem_schema_version set version=${version - 1};`);
      expect(migrateSchema(driver, { required: version })).toEqual({ from: version - 1, to: version, applied: [version] });
      expect(migrateSchema(driver, { required: version }).applied).toEqual([]);
      appendAndCheck(app.db, before);
    } finally { driver.close(); }
  } else {
    const home = mkdtempSync(join(tmpdir(), "omem-meter-upgrade-")), path = join(home, "omem.db");
    try {
      const old = openDb(path, { through: version - 1 });
      let before: unknown[];
      try {
        run(old, "insert into audit_events(at,actor,action,target,detail) values(?,?,?,?,?)", "2020-01-01", "system", "test.security", "fixture", "{}");
        before = all(old, "select * from audit_events");
        expect(() => count(old)).toThrow();
      } finally { old.close(); }
      const next = openDb(path, { through: version });
      try { appendAndCheck(next, before); } finally { next.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
});
