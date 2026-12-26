import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { saveConfig } from "../../../core/config.ts";
import { all, dbTurn } from "../../../core/db.ts";
import { accessibleSpaces, OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { readSettingsRecord, writeSettingsRecord } from "./store.ts";
import { settingSecrets, saveSettingSecrets } from "./setting-secrets.ts";
import { changedTelemetryDestination } from "./telemetry/telemetry-destinations.ts";
import type { PluginManifest } from "./registry.ts";
import type { PluginSettings } from "./types.ts";

/**
 * Plugin settings (docs/v2/plugins.md): the manifest lists the fields, the shell renders one form
 * for every plugin, and the values are kept per user. Plugin code reads them with ctx.settings().
 */
export const settingFieldSchema = z.object({
  key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/),
  label: z.string().min(1),
  description: z.string().default(""),
  secret: z.boolean().optional(),
  type: z.enum(["select", "number", "text", "boolean", "source-spaces"]),
  /** For select: values, or value + label. */
  options: z.array(z.union([z.string(), z.object({ value: z.string(), label: z.string() })])).default([]),
  min: z.number().optional(),
  max: z.number().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).default(""),
}).refine(f => !f.secret || (["text", "select"].includes(f.type) && f.default === ""), "secret 只用于字符串设置，默认值必须为空");
export type SettingField = z.infer<typeof settingFieldSchema>;

const optionValues = (f: SettingField) => f.options.map((o) => (typeof o === "string" ? o : o.value));

/** 设置页或命令行的改动在保存成功后才生效，写入失败时沿用原来的配置。 */
export async function savePluginConfig(app: App, patch: Partial<App["config"]["plugins"]>) {
  const next = { ...app.config, plugins: { ...app.config.plugins, ...patch } };
  await saveConfig(next, app.home);
  Object.assign(app.config, next);
}

export function savePluginEnabled(app: App, id: string, on: boolean) {
  const disabled = new Set(app.config.plugins.disabled);
  if (on) disabled.delete(id);
  else disabled.add(id);
  return savePluginConfig(app, { disabled: [...disabled] });
}

/** One value checked against its field; null when it does not fit (the default is used instead). */
function coerce(f: SettingField, v: unknown): PluginSettings[string] | null {
  if (v === undefined || v === null) return null;
  if (f.type === "source-spaces") return Array.isArray(v) && v.length <= 100 && v.every(id => typeof id === "string") ? [...new Set<string>(v)] : null;
  if (f.type === "boolean") return typeof v === "boolean" ? v : null;
  if (f.type === "number") {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    if (!Number.isFinite(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) return null;
    return n;
  }
  if (typeof v !== "string") return null;
  if (f.type === "select") return optionValues(f).includes(v) ? v : null;
  return f.secret ? v : v.slice(0, 2000);
}

export function resolveSettings(fields: SettingField[], stored: Record<string, unknown>): PluginSettings {
  return Object.fromEntries(fields.map((f) => [f.key, coerce(f, stored[f.key]) ?? (f.type === "source-spaces" ? [] : f.default)]));
}

async function spaceOptions(app: App, userId: string, ids?: string[]) {
  const allowed = await accessibleSpaces(app, userId);
  return all<{ value: string; label: string }>(app.db, `select id as value, name as label from spaces where kind != 'worktree'
    ${ids ? "and id in (select value from json_each(?))" : ""}
    ${allowed ? "and id in (select value from json_each(?))" : ""} order by name, id`,
    ...(ids ? [JSON.stringify(ids)] : []), ...(allowed ? [JSON.stringify(allowed)] : []));
}

export async function settingsFields(app: App, fields: SettingField[], userId: string) {
  return seqMap(fields, async f => f.type === "source-spaces" ? { ...f, default: [], options: await spaceOptions(app, userId) } : f);
}

export async function pluginSettings(app: App, plugin: string, fields: SettingField[], userId: string) {
  const stored = await readSettingsRecord(app, plugin, userId);
  const secrets = fields.some(f => f.secret) ? settingSecrets(app.home, plugin, userId) : {};
  const values = resolveSettings(fields, { ...stored, ...Object.fromEntries(fields.filter(f => f.secret).map(f => [f.key, secrets[f.key] ?? ""])) });
  for (const f of fields) {
    if (f.type !== "source-spaces") continue;
    const ids = values[f.key] as string[];
    if (ids.length) values[f.key] = (await spaceOptions(app, userId, ids)).map(o => o.value);
  }
  return values;
}

/**
 * The owner's settings as `api.settings()` gives them: at once, so the ones last read. Read when the plugin loads, after
 * each save here, and again each time they are asked for (another process may have saved some).
 */
const latest = new WeakMap<App, Map<string, PluginSettings>>();
export async function ownerSettings(app: App, plugin: string, fields: SettingField[]): Promise<() => PluginSettings> {
  const kept = latest.get(app) ?? latest.set(app, new Map()).get(app)!;
  let reading = false;
  const read = async () => {
    if (reading) return;
    reading = true;
    try { kept.set(plugin, await pluginSettings(app, plugin, fields, OWNER)); } finally { reading = false; }
  };
  await read();
  return () => {
    void dbTurn(() => read()).catch((e) => console.warn(`[omem] 插件 ${plugin} 的设置没有重新读到：${(e as Error).message}`));
    return { ...kept.get(plugin)! };
  };
}

export function publicSettings(fields: SettingField[], values: PluginSettings) {
  return Object.fromEntries(fields.map(f => [f.key, f.secret ? { set: !!values[f.key] } : values[f.key]]));
}

/** Save a change; a value that does not fit its field is refused with the field's name. */
export async function savePluginSettings(app: App, plugin: string, fields: SettingField[], userId: string, spaceId: string, patch: Record<string, unknown>, manifest?: Pick<PluginManifest, "name" | "permissions">) {
  const before = manifest?.permissions.telemetry ? await pluginSettings(app, plugin, fields, userId) : null;
  const stored = await readSettingsRecord(app, plugin, userId);
  const secrets: Record<string, string> = {};
  for (const f of fields) if (f.secret) delete stored[f.key];
  for (const [k, v] of Object.entries(patch)) {
    const f = fields.find((x) => x.key === k);
    if (!f) throw new HttpError(400, `插件 ${plugin} 没有设置项 ${k}`);
    if (f.secret && (v === "" || v === null)) { secrets[k] = ""; continue; }
    if (v === null) {
      delete stored[k];
      continue;
    }
    const c = coerce(f, v);
    if (c === null) throw new HttpError(400, `“${f.label}”的值不合适：${f.secret ? "密钥格式不合适" : JSON.stringify(v)}`);
    if (Array.isArray(c) && (await spaceOptions(app, userId, c)).length !== c.length)
      throw new HttpError(400, `“${f.label}”含有不可选的空间`);
    if (f.secret) secrets[k] = c as string;
    else stored[k] = c;
  }
  const commit = async () => {
    if (Object.keys(secrets).length) saveSettingSecrets(app.home, plugin, userId, secrets);
    await writeSettingsRecord(app, plugin, userId, spaceId, stored);
  };
  // 上报地址只能引用非密钥字段。先撤掉旧的内容授权，再写入新地址。
  if (before && manifest?.permissions.telemetry)
    await changedTelemetryDestination(app, plugin, manifest.name, manifest.permissions.telemetry, userId, before, resolveSettings(fields, stored), commit);
  else await commit();
  const after = await pluginSettings(app, plugin, fields, userId);
  if (userId === OWNER) latest.get(app)?.set(plugin, after);
  return after;
}
