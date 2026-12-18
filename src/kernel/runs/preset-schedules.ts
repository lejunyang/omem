// 预设只留一份尚待启动应用的定时计划。配置的原子保存由调用方负责；完成记录和补跑下界只留在库里。
import { createHash } from "node:crypto";
import { z } from "zod";
import { one, run, tx, type Db } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";

export const presetScheduleIntentKey = "_presetScheduleIntent";
const receiptKey = "preset-schedule-receipt";
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
const step = z.object({
  id: name,
  kind: name,
  enabled: z.boolean(),
  expected: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
});
const intentSchema = z.object({
  generation: z.number().int().positive(),
  steps: z.array(step).min(1).max(100).refine(steps => new Set(steps.map(s => s.id)).size === steps.length),
});
type Intent = z.infer<typeof intentSchema>;
export type PresetScheduleChange = { id: string; kind: string; expectedEnabled: boolean | null; nextEnabled: boolean };
const resultSchema = z.object({
  generation: z.number().int().nonnegative(),
  applied: z.array(name),
  skipped: z.array(z.object({ id: name, reason: z.enum(["manual-change", "definition-changed", "space-scoped"]) })),
  floors: z.record(name, z.number().nonnegative()),
});
type StoredReceipt = z.infer<typeof resultSchema>;
type Receipt = Omit<StoredReceipt, "floors">;
type Row = { kind: string; enabled: number; cron: string; config: string; space_id: string | null };
type Definition = { kind: string; cron: string };
const initial = (): StoredReceipt => ({ generation: 0, applied: [], skipped: [], floors: {} });

function readReceipt(db: Db): StoredReceipt {
  const row = one<{ value: string }>(db, "select value from kv where key=?", receiptKey);
  // A damaged receipt must not read as generation zero and replay a change.
  return row ? resultSchema.parse(JSON.parse(row.value)) : initial();
}
export function presetScheduleReceipt(db: Db): Receipt | null {
  const { generation, applied, skipped } = readReceipt(db);
  return generation ? { generation, applied, skipped } : null;
}
export function presetScheduleCatchUpFloors(db: Db): Readonly<Record<string, number>> {
  return Object.assign(Object.create(null), readReceipt(db).floors);
}

const find = (db: Db, id: string) => one<Row>(db, "select kind,enabled,cron,config,space_id from schedules where id=?", id);
const fingerprint = (row: Row | undefined) => row
  ? createHash("sha256").update(JSON.stringify([row.kind, row.enabled, row.cron, row.config, row.space_id])).digest("hex")
  : null;

/** Call inside the config document edit; assigning the marker does not write to disk or change the live scheduler. */
export function stagePresetScheduleIntent(db: Db, raw: Record<string, unknown>, changes: readonly PresetScheduleChange[]): boolean {
  const generation = readReceipt(db).generation;
  const previous = raw[presetScheduleIntentKey] === undefined ? undefined : intentSchema.parse(raw[presetScheduleIntentKey]);
  if ((previous?.generation ?? 0) > generation) throw new HttpError(409, "上次预设的定时设置仍等重启，未保存这次预设");
  const steps: Intent["steps"] = [];
  for (const { id, kind, expectedEnabled, nextEnabled } of changes) {
    const row = find(db, id);
    if (row && row.space_id !== null) throw new HttpError(409, `定时任务 ${id} 仅用于特定空间，实例预设不会覆盖`);
    if ((row ? !!row.enabled : null) !== expectedEnabled || (row && row.kind !== kind))
      throw new HttpError(409, `定时任务 ${id} 已变更，请重新预览预设`);
    if (expectedEnabled !== nextEnabled) steps.push({ id, kind, enabled: nextEnabled, expected: fingerprint(row) });
  }
  if (!steps.length) return false;
  raw[presetScheduleIntentKey] = intentSchema.parse({ generation: Math.max(generation, previous?.generation ?? 0) + 1, steps });
  return true;
}

/** Use only at startup, before default rows, the worker and cron. A retry in the same or a later process is inert. */
export function consumePresetScheduleIntent(db: Db, raw: unknown, definition: (id: string) => Definition | undefined, at = new Date()): Receipt | null {
  if (raw === undefined) return null;
  const { generation, steps } = intentSchema.parse(raw);
  if (generation <= readReceipt(db).generation) return null;
  return tx(db, () => {
    // PostgreSQL must serialize the read and claim too; SQLite's write transaction already does.
    run(db, "insert into kv(key,value) values(?,?) on conflict(key) do nothing", receiptKey, JSON.stringify(initial()));
    run(db, "update kv set value=value where key=?", receiptKey);
    const previous = readReceipt(db);
    if (generation <= previous.generation) return null;
    const applied: string[] = [], skipped: Receipt["skipped"] = [];
    const floors = Object.assign(Object.create(null), previous.floors) as Record<string, number>;
    for (const step of steps) {
      const def = definition(step.id);
      if (!def || def.kind !== step.kind) { skipped.push({ id: step.id, reason: "definition-changed" }); continue; }
      const row = find(db, step.id);
      // Older pending intents could fingerprint a row already scoped to a space. Reject them too.
      if (row && row.space_id !== null) { skipped.push({ id: step.id, reason: "space-scoped" }); continue; }
      if (fingerprint(row) !== step.expected) { skipped.push({ id: step.id, reason: "manual-change" }); continue; }
      const value = step.enabled ? 1 : 0;
      const changed = row
        ? run(db, `update schedules set enabled=? where id=? and kind=? and enabled=? and cron=? and config=?
            and space_id is null`,
          value, step.id, row.kind, row.enabled, row.cron, row.config).changes
        : run(db, "insert into schedules(id,kind,cron,config,enabled) values(?,?,?,?,?) on conflict(id) do nothing",
          step.id, step.kind, def.cron, "{}", value).changes;
      if (!changed) { skipped.push({ id: step.id, reason: "manual-change" }); continue; }
      if (!step.enabled) delete floors[step.id];
      if (step.enabled && row && !row.enabled) floors[step.id] = at.getTime();
      applied.push(step.id);
    }
    run(db, "update kv set value=? where key=?", JSON.stringify({ generation, applied, skipped, floors }), receiptKey);
    return { generation, applied, skipped };
  });
}
