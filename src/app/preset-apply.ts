import { isDeepStrictEqual } from "node:util";
import type { App } from "../core/app.ts";
import { configSchema, editConfigDocument, moveOldSettings, readConfigDocument } from "../core/config.ts";
import { all, dbBackend, run, tx } from "../core/db.ts";
import { HttpError, now } from "../core/util.ts";
import { channelList } from "../kernel/channels/registry.ts";
import { databaseSchema, databaseSelection } from "../kernel/db/sql-driver/config.ts";
import { can, isOwner } from "../kernel/identity/permissions.ts";
import { resolveDisabled } from "../kernel/modules/host.ts";
import { insertScheduleIfMissing } from "../kernel/runs/schedule-rows.ts";
import { refreshScheduler } from "../kernel/runs/scheduler.ts";
import { moduleList } from "./module-list.ts";
import { presets, presetScheduleDefinition, previewPreset, type PresetPlan } from "./presets.ts";

export async function requirePresetAccess(app: App, userId: string) {
  if (!await isOwner(app, userId) || !await can(app, userId, "settings.system.edit")) throw new HttpError(403, "只有实例管理员可以操作预设");
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The planner is the only producer of patch keys. Arrays replace; everything outside listed leaves stays as stored. */
function mergePresetPatch(target: Record<string, unknown>, patch: PresetPlan["configPatch"] | Record<string, unknown>) {
  for (const [key, value] of Object.entries(patch)) {
    const fields = asRecord(value);
    if (!fields) { target[key] = value; continue; }
    const branch = asRecord(target[key]) ?? {};
    mergePresetPatch(branch, fields);
    target[key] = branch;
  }
}

async function calculate(app: App, presetId: string, config: Record<string, unknown>) {
  const configured = databaseSchema.safeParse(config.database ?? {});
  // A staged database switch could leave this process pointing at a different library.
  if (!configured.success || !isDeepStrictEqual(databaseSelection(configured.data), app.config.database)
    || dbBackend(app.db) !== app.config.database.backend)
    throw new HttpError(409, "数据连接设置已变化，重新打开该库后再预览预设");

  // The normal schedule view omits rows owned by disabled modules.
  const schedules = (await all<{ id: string; kind: string; enabled: number; scoped: number; cron: string; config: string }>(app.db,
    "select id,kind,enabled,case when space_id is null then 0 else 1 end as scoped,cron,config from schedules order by id"))
    .map(row => ({ ...row, enabled: !!row.enabled, scoped: !!row.scoped }));
  // No connection attempt, token lookup or configuration changes just to generate a setup hint.
  const connectedChannels = channelList(app).map(c => c.provider);
  const plan = previewPreset(presetId, { config: moveOldSettings(structuredClone(config)), schedules, connectedChannels });
  return { plan, schedules };
}

/** Return reviewed metadata, not the raw patch (which preserves unmanaged IDs) or the schedule compare-and-swap inputs. */
function publicPlan(p: PresetPlan) {
  const { presetId, revision, status, phases, requiresRestart, changes, conflicts, channels, warnings } = p;
  return { presetId, revision, status, phases, requiresRestart, changes, conflicts, channels, warnings };
}

export async function listPresets(app: App, userId: string) {
  await requirePresetAccess(app, userId);
  const raw = readConfigDocument(app.home);
  return {
    presets: presets.map(({ id, label }) => ({ id, label })),
    presetId: presets.find(p => p.id === raw.presetId)?.id ?? null,
  };
}

export async function previewPresetApplication(app: App, userId: string, presetId: string) {
  await requirePresetAccess(app, userId);
  return publicPlan((await calculate(app, presetId, readConfigDocument(app.home))).plan);
}

function validateCandidate(raw: Record<string, unknown>) {
  // Run the same startup migration and core schema on a copy. Persisting the parsed output here would rewrite all defaults.
  const checked = configSchema.safeParse(moveOldSettings(structuredClone(raw)));
  if (!checked.success) throw new HttpError(409, "合并后的设置不通过实例配置校验，未应用预设");
  const { off } = resolveDisabled(moduleList, checked.data.modules.disabled);
  for (const mod of moduleList) {
    if (!mod.config || off.has(mod.id)) continue;
    if (!mod.config.schema.safeParse(checked.data[mod.id] ?? {}).success)
      throw new HttpError(409, `模块 ${mod.id} 的设置需要先修复，未应用预设`);
  }
}

export type PresetApplyReceipt = {
  presetId: string;
  status: "saved" | "unchanged";
  requiresRestart: boolean;
  skipped: PresetPlan["skipped"];
  configChanges: number;
  scheduleChanges: number;
};

/** editConfigDocument 在回调返回后才写文件。写入失败时，外层事务回滚定时改动。 */
export async function applyPreset(app: App, userId: string, presetId: string, revision: string): Promise<PresetApplyReceipt> {
  await requirePresetAccess(app, userId);
  if (!/^[a-f0-9]{64}$/.test(revision)) throw new HttpError(400, "请先预览并提供本次预览的版本");
  const result = await tx(app.db, () => editConfigDocument<PresetApplyReceipt>(app.home, async raw => {
    const { plan, schedules } = await calculate(app, presetId, raw);
    if (plan.revision !== revision) throw new HttpError(409, "预设涉及的设置已变化，请重新预览");
    if (plan.status === "blocked") throw new HttpError(409, "预设存在阻止应用的冲突，请先检查预览");
    const configChanges = plan.changes.filter(change => change.phase === "config").length;
    if (configChanges) {
      mergePresetPatch(raw, plan.configPatch);
      validateCandidate(raw);
    }
    const { skipped, requiresRestart } = plan;
    let scheduleChanges = 0;
    const at = now();
    for (const { id, kind, expectedEnabled, nextEnabled } of plan.schedules) {
      const row = schedules.find(s => s.id === id);
      const changed = expectedEnabled === null
        ? await insertScheduleIfMissing(app.db, { id, kind, cron: presetScheduleDefinition(id)!.cron, enabled: nextEnabled })
        : (await run(app.db, `update schedules set enabled=?,last_run_at=case when enabled=0 then ? else last_run_at end
            where id=? and kind=? and enabled=? and cron=? and config=? and space_id is null`,
          Number(nextEnabled), at, id, kind, Number(expectedEnabled), row!.cron, row!.config)).changes;
      if (changed) scheduleChanges++;
      else skipped.push({ id, reason: "manual-change" });
    }
    const status = configChanges || scheduleChanges ? "saved" : "unchanged";
    return { changed: configChanges > 0, result: { presetId, status, requiresRestart, skipped, configChanges, scheduleChanges } };
  }));
  if (result.scheduleChanges) await refreshScheduler(app);
  return result;
}
