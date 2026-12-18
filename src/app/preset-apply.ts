import { isDeepStrictEqual } from "node:util";
import type { App } from "../core/app.ts";
import { configSchema, editConfigDocument, moveOldSettings, readConfigDocument } from "../core/config.ts";
import { all, dbBackend } from "../core/db.ts";
import { HttpError } from "../core/util.ts";
import { channelList } from "../kernel/channels/registry.ts";
import { databaseSchema, databaseSelection } from "../kernel/db/sql-driver/config.ts";
import { can, isOwner } from "../kernel/identity/permissions.ts";
import { resolveDisabled } from "../kernel/modules/host.ts";
import { presetScheduleIntentKey, presetScheduleReceipt, stagePresetScheduleIntent } from "../kernel/runs/preset-schedules.ts";
import { moduleList } from "./module-list.ts";
import { presets, previewPreset, type PresetPlan } from "./presets.ts";

export function requirePresetAccess(app: App, userId: string) {
  if (!isOwner(app, userId) || !can(app, userId, "settings.system.edit")) throw new HttpError(403, "只有实例管理员可以操作预设");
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

function calculate(app: App, presetId: string, config: Record<string, unknown>) {
  const configured = databaseSchema.safeParse(config.database ?? {});
  // A staged database switch could leave this process pointing at a different library. Do not set its schedule intent.
  if (!configured.success || !isDeepStrictEqual(databaseSelection(configured.data), app.config.database)
    || dbBackend(app.db) !== app.config.database.backend)
    throw new HttpError(409, "数据连接设置已变化，重新打开该库后再预览预设");

  // The normal schedule view omits rows owned by disabled modules. Include them without reading cron or configuration.
  const schedules = all<{ id: string; kind: string; enabled: number; scoped: number }>(app.db,
    "select id,kind,enabled,case when space_id is null then 0 else 1 end as scoped from schedules order by id")
    .map(({ id, kind, enabled, scoped }) => ({ id, kind, enabled: !!enabled, scoped: !!scoped }));
  // No connection attempt, token lookup or configuration changes just to generate a setup hint.
  const connectedChannels = channelList(app).map(c => c.provider);
  return previewPreset(presetId, { config: moveOldSettings(structuredClone(config)), schedules, connectedChannels });
}

/** Return reviewed metadata, not the raw patch (which preserves unmanaged IDs) or the schedule compare-and-swap inputs. */
function publicPlan(p: PresetPlan) {
  const { presetId, revision, status, phases, requiresRestart, changes, conflicts, channels, warnings } = p;
  return { presetId, revision, status, phases, requiresRestart, changes, conflicts, channels, warnings };
}

function savedReceipt(app: App) {
  try { return presetScheduleReceipt(app.db); }
  catch { throw new HttpError(409, "预设定时的应用记录有误，请先修复"); }
}

function awaitingRestart(raw: Record<string, unknown>, receipt: ReturnType<typeof presetScheduleReceipt>) {
  const generation = asRecord(raw[presetScheduleIntentKey])?.generation;
  return typeof generation === "number" && generation > (receipt?.generation ?? 0);
}

export function listPresets(app: App, userId: string) {
  requirePresetAccess(app, userId);
  const raw = readConfigDocument(app.home);
  const receipt = savedReceipt(app);
  return {
    presets: presets.map(({ id, label }) => ({ id, label })),
    presetId: presets.find(p => p.id === raw.presetId)?.id ?? null,
    pendingSchedules: awaitingRestart(raw, receipt),
    receipt: receipt ? { applied: receipt.applied, skipped: receipt.skipped } : null,
  };
}

export function previewPresetApplication(app: App, userId: string, presetId: string) {
  requirePresetAccess(app, userId);
  return publicPlan(calculate(app, presetId, readConfigDocument(app.home)));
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
  pendingSchedules: boolean;
  configChanges: number;
  scheduleChanges: number;
};

/** The CLI, HTTP and setup all require a reviewed revision. Nothing applies to the live instance before restart. */
export function applyPreset(app: App, userId: string, presetId: string, revision: string): PresetApplyReceipt {
  requirePresetAccess(app, userId);
  if (!/^[a-f0-9]{64}$/.test(revision)) throw new HttpError(400, "请先预览并提供本次预览的版本");
  return editConfigDocument<PresetApplyReceipt>(app.home, raw => {
    const plan = calculate(app, presetId, raw);
    if (plan.revision !== revision) throw new HttpError(409, "预设涉及的设置已变化，请重新预览");
    if (plan.status === "blocked") throw new HttpError(409, "预设存在阻止应用的冲突，请先检查预览");
    const configChanges = plan.changes.filter(change => change.phase === "config").length;
    if (plan.status === "unchanged") {
      const pendingSchedules = awaitingRestart(raw, savedReceipt(app));
      return { changed: false, result: { presetId, status: "unchanged", requiresRestart: pendingSchedules,
        pendingSchedules, configChanges, scheduleChanges: 0 } };
    }
    mergePresetPatch(raw, plan.configPatch);
    validateCandidate(raw);
    let pendingSchedules: boolean;
    try { pendingSchedules = stagePresetScheduleIntent(app.db, raw, plan.schedules); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, "无法记录预设定时，未保存设置");
    }
    return { changed: true, result: { presetId, status: "saved", requiresRestart: plan.requiresRestart,
      pendingSchedules, configChanges, scheduleChanges: plan.schedules.length } };
  });
}
