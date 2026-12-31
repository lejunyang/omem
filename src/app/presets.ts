import "./context-list.ts";
import { createHash } from "node:crypto";
import { configSchema } from "../core/config.ts";
import { HttpError } from "../core/util.ts";
import { contextDeclarations, registeredContextConsumers } from "../kernel/modules/context-registry.ts";
import { resolveContextState } from "../kernel/modules/context-state.ts";
import { resolveDisabled } from "../kernel/modules/host.ts";
import { defaultSchedule } from "../kernel/runs/scheduler.ts";
import { moduleList } from "./module-list.ts";

const moduleIds = [
  "actions", "skills", "memory", "wiki", "work", "learn", "insights", "improve", "profiles", "studies", "designs",
  "mocks", "uidesign", "metrics", "items", "lines", "tracking", "flows", "rules", "mentions", "situations", "coding", "intake", "supervise", "emulator", "queries", "topics",
] as const;
const contextIds = [
  "sources", "chats", "people", "pages", "memory", "definitions", "metrics", "search", "items", "lines",
  "requirements", "work", "skills", "agents", "asks", "cases", "repo-lessons", "flows", "answers", "topics",
] as const;
const businessIds = [
  "heartbeat", "activity", "asks-backfill", "note-review", "item-sweep", "quality-audit", "profile-review",
  "outcome-review", "repo-sync", "digest", "platform-sync", "archive-sweep",
  "memory-review", "memory-organize", "dream", "wiki-coverage", "miss-scout", "wiki-resolve", "work-state",
  "learn", "learning-digest", "replay", "eval-collect", "item-digest", "item-provider-sync", "review-thread-sync",
  "brief", "weekly-report", "topic-checks",
] as const;
type ModuleId = typeof moduleIds[number];
type ContextId = typeof contextIds[number];
type BusinessId = typeof businessIds[number];
type ChannelId = "lark" | "telegram" | "onebot";

type PresetSettings = {
  embeddings?: { provider: "none" };
  rerank?: { enabled: boolean };
  memory?: { review: { enabled: boolean } };
  notes?: { review: { enabled: boolean } };
  replies?: { outcome: { enabled?: boolean; review?: { enabled: boolean } } };
};
type Preset = {
  id: string;
  label: string;
  modules: readonly ModuleId[];
  context: readonly ContextId[];
  settings: PresetSettings;
  schedules: readonly { id: BusinessId; kind: BusinessId; enabled: boolean }[];
  channels?: readonly ChannelId[];
};
const schedules = (...enabled: BusinessId[]): Preset["schedules"] =>
  businessIds.map(id => ({ id, kind: id, enabled: enabled.includes(id) }));
const coreContext = ["sources", "search", "asks", "answers"] as const;
const workModules = ["actions", "memory", "wiki", "skills", "items", "lines", "work", "profiles", "rules", "situations", "intake", "supervise", "queries", "topics"] as const;
const workContext = [...coreContext, "chats", "people", "pages", "memory", "definitions", "items", "lines", "work", "skills", "agents", "cases", "topics"] as const;

export const presets = [
  {
    id: "personal-notes", label: "个人笔记",
    modules: ["actions", "memory", "wiki"], context: [...coreContext, "pages", "memory"],
    settings: { embeddings: { provider: "none" }, rerank: { enabled: false }, memory: { review: { enabled: false } },
      notes: { review: { enabled: false } }, replies: { outcome: { enabled: false } } },
    schedules: schedules(),
  },
  {
    id: "team-development", label: "团队研发",
    modules: [...workModules, "tracking", "flows", "coding", "designs", "emulator"],
    context: [...workContext, "requirements", "flows", "repo-lessons"],
    // 巡检也能触发回复复盘；只把它的定时行关掉不够。不改回复授权或旧记录。
    settings: { replies: { outcome: { review: { enabled: false } } } },
    schedules: schedules("wiki-coverage", "wiki-resolve", "memory-review", "memory-organize", "work-state", "item-sweep", "heartbeat", "repo-sync", "topic-checks"),
    channels: ["lark"],
  },
  {
    id: "on-call", label: "值班",
    modules: [...workModules, "mentions", "metrics"],
    context: [...workContext, "metrics"],
    // 巡检也能触发回复复盘；只把它的定时行关掉不够。不改回复授权或旧记录。
    settings: { replies: { outcome: { review: { enabled: false } } } },
    schedules: schedules("heartbeat", "item-sweep", "memory-review", "wiki-resolve", "work-state", "topic-checks"),
    channels: ["lark"],
  },
] as const satisfies readonly Preset[];
export const presetSchedules = Object.fromEntries(presets.map(p => [p.id, p.schedules]));

export function presetScheduleDefinition(id: string): { id: string; kind: string; cron: string; enabled: boolean } | undefined {
  if (!(businessIds as readonly string[]).includes(id)) return;
  const definition = moduleList.flatMap(m => m.schedules ?? []).find(s => s.id === id) ?? defaultSchedule(id);
  if (definition) return { id, kind: definition.kind, cron: definition.cron, enabled: definition.enabled };
}

export type PresetConfigPatch = PresetSettings & { presetId?: string; modules?: { disabled: string[] }; context?: { disabled: string[] } };
export type PresetScheduleChange = { id: string; kind: string; expectedEnabled: boolean | null; nextEnabled: boolean };
type SkippedSchedule = { id: string; reason: "manual-change" | "definition-changed" | "space-scoped" };
export type PresetInput = {
  config: Record<string, unknown>;
  schedules: readonly { id: string; kind: string; enabled: boolean; scoped?: boolean }[];
  connectedChannels?: readonly string[];
};
type Phase = "config" | "schedules";
type Status = "ready" | "unchanged" | "blocked";
type Value = string | boolean | null;
type Change = { phase: Phase; path: string; previous: Value; next: Value };
type Conflict = { phase: Phase; path: string; code: "override" | "invalid-config" | "unavailable" | "schedule-kind" | "schedule-space"; blocking: boolean };

export type PresetPlan = {
  presetId: string;
  revision: string;
  status: Status;
  phases: Record<Phase, Status>;
  requiresRestart: boolean;
  configPatch: PresetConfigPatch;
  schedules: readonly PresetScheduleChange[];
  skipped: SkippedSchedule[];
  changes: readonly Change[];
  conflicts: readonly Conflict[];
  channels: readonly { id: ChannelId; connected: boolean }[];
  warnings: readonly "existing-reply-authorization"[];
};
const settingsSchema = configSchema.pick({ modules: true, context: true, embeddings: true, rerank: true, memory: true, notes: true, replies: true });
const record = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const managed = (ids: readonly string[], universe: readonly string[]) => universe.filter(id => ids.includes(id));

/** 只在模板负责的已知范围内改名单。连接模块、未来 ID 和用户保留的其他项目不属于模板。 */
function switches(current: readonly string[], scope: readonly string[], enabled: readonly string[]): string[] {
  return [
    ...current.filter(id => !scope.includes(id) || !enabled.includes(id)),
    ...scope.filter(id => !enabled.includes(id) && !current.includes(id)),
  ];
}

function settingsObject(input: Record<string, unknown>) {
  return Object.fromEntries(Object.keys(settingsSchema.shape).filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
}

function readPath(input: Record<string, unknown>, path: readonly string[]) {
  return path.reduce<unknown>((value, key) => record(value)[key], input);
}

const settingPaths = [
  ["embeddings", "provider"], ["rerank", "enabled"], ["memory", "review", "enabled"],
  ["notes", "review", "enabled"], ["replies", "outcome", "enabled"], ["replies", "outcome", "review", "enabled"],
] as const;
const safeValue = (value: unknown): Value => typeof value === "boolean" || value === "none" || value === "local" || value === "api"
  ? value : typeof value === "string" && value.startsWith("plugin:") ? "plugin" : null;

function setPath(target: Record<string, unknown>, path: readonly string[], value: Value) {
  for (const key of path.slice(0, -1)) {
    target[key] ??= {};
    target = record(target[key]);
  }
  target[path.at(-1)!] = value;
}

/** 不打开数据目录，不改全局开关、不碰定时器。计划只能由当前快照和内置模板重算。 */
export function previewPreset(presetId: string, current: PresetInput): PresetPlan {
  const preset: Preset | undefined = presets.find(p => p.id === presetId);
  if (!preset) throw new HttpError(404, "没有这个预设");
  const configPatch: PresetConfigPatch = {};
  const changes: Change[] = [], conflicts: Conflict[] = [];
  const scheduleChanges: PresetScheduleChange[] = [];
  const skipped: SkippedSchedule[] = [];
  // 去掉所有不相关的字段；解析失败只报告路径，不回显输入值或带着值的 Zod 错误。
  const settings = settingsSchema.safeParse(settingsObject(current.config));
  const declaredContexts = contextDeclarations();
  const knownModules = new Set(moduleList.map(m => m.id));
  const knownContexts = new Set(declaredContexts.map(c => c.declaration.id));
  const blocked = (phase: Phase, path: string, code: Conflict["code"]) => conflicts.push({ phase, path, code, blocking: true });
  const changed = (phase: Phase, path: string, previous: Value, next: Value, explicit = false) => {
    changes.push({ phase, path, previous, next });
    if (explicit) conflicts.push({ phase, path, code: "override", blocking: false });
  };
  const rawPreset = current.config.presetId;
  const previous = presets.find(p => p.id === rawPreset);
  const previousPreset = previous?.id ?? null;
  // revision 只绑定模板涉及的明示值及标准行，不绑定其他用户配置、连接或凭据。
  const basis: unknown[] = [1, preset, previousPreset];
  if (!settings.success) {
    for (const key of new Set(settings.error.issues.map(e => String(e.path[0]))))
      blocked("config", key, "invalid-config");
  } else {
    for (const id of moduleIds) if (!knownModules.has(id)) blocked("config", "modules." + id, "unavailable");
    for (const id of contextIds) if (!knownContexts.has(id)) blocked("config", "context." + id, "unavailable");
    const beforeModule = settings.data.modules.disabled, beforeContext = settings.data.context.disabled;
    const switchable = declaredContexts.filter(c => c.declaration.switchable).map(c => c.declaration.id);
    const managedContext = managed(switchable, contextIds);
    const nextModule = switches(beforeModule, moduleIds, preset.modules);
    const nextContext = switches(beforeContext, managedContext, preset.context);
    const moduleOff = resolveDisabled(moduleList, nextModule).off;
    const snapshot = resolveContextState({
      contexts: declaredContexts, modules: [...knownModules], modulesOff: new Set(moduleOff.keys()), disabled: nextContext,
      consumers: [...registeredContextConsumers(), ...moduleList.flatMap(m => (m.consumers ?? []).map(consumer => ({ owner: m.id, consumer, module: m.id })))],
    });
    for (const id of preset.modules) if (moduleOff.has(id)) blocked("config", "modules." + id, "unavailable");
    for (const id of preset.context) if (snapshot.off.some(c => c.id === id)) blocked("config", "context." + id, "unavailable");
    // 不去覆盖用户早已写下但被宿主忽略的核心项；模板若关闭其依赖，必须报错。
    for (const { id, reason } of snapshot.refused)
      if (reason.startsWith("requires ") && managedContext.includes(reason.slice(9))) blocked("config", "context." + id, "unavailable");
    for (const [key, scope, before, next] of [
      ["modules", moduleIds, beforeModule, nextModule], ["context", managedContext, beforeContext, nextContext],
    ] as const) {
      basis.push([key, managed(before, scope)]);
      if (before.length !== next.length || before.some((id, i) => next[i] !== id)) {
        configPatch[key] = { disabled: next };
        for (const id of scope) if (before.includes(id) !== next.includes(id))
          changed("config", key + "." + id, !before.includes(id), !next.includes(id), Array.isArray(record(current.config[key]).disabled));
      }
    }
    const patch = configPatch as Record<string, unknown>;
    for (const path of settingPaths) {
      const desired = readPath(preset.settings, path);
      if (desired === undefined) continue;
      const raw = readPath(current.config, path);
      const parsed = readPath(settings.data, path);
      const old = safeValue(parsed);
      const next = safeValue(desired);
      // 提供方可能指向私有插件；公开计划只写类别，不包含标识和值以外的字段。
      basis.push([path.join("."), raw === undefined ? null : parsed]);
      if (raw === undefined || old !== next) {
        setPath(patch, path, next);
        changed("config", path.join("."), old, next, raw !== undefined);
      }
    }
    if (rawPreset !== presetId) {
      configPatch.presetId = presetId;
      changed("config", "presetId", previousPreset, presetId);
    }
  }

  for (const s of preset.schedules) {
    const definition = presetScheduleDefinition(s.id);
    const row = current.schedules.find(row => row.id === s.id);
    if (!definition || definition.kind !== s.kind || (row && row.kind !== s.kind)) {
      skipped.push({ id: s.id, reason: "definition-changed" });
      conflicts.push({ phase: "schedules", path: s.id, code: definition?.kind === s.kind ? "schedule-kind" : "unavailable", blocking: false });
      basis.push([s.id, "conflict"]);
      continue;
    }
    if (row?.scoped) {
      skipped.push({ id: s.id, reason: "space-scoped" });
      conflicts.push({ phase: "schedules", path: s.id, code: "schedule-space", blocking: false });
      basis.push([s.id, "scope-conflict"]);
      continue;
    }
    const expected = row?.enabled ?? null;
    basis.push([s.id, expected]);
    if (expected !== s.enabled) {
      const prior = previous?.schedules.find(task => task.id === s.id);
      if (row && prior && row.enabled !== prior.enabled) {
        skipped.push({ id: s.id, reason: "manual-change" });
        continue;
      }
      scheduleChanges.push({ id: s.id, kind: s.kind, expectedEnabled: expected, nextEnabled: s.enabled });
      changed("schedules", s.id, expected, s.enabled, expected !== null);
    }
  }
  const phaseStatus = (phase: Phase): Status => conflicts.some(c => c.phase === phase && c.blocking)
    ? "blocked" : changes.some(c => c.phase === phase) ? "ready" : "unchanged";
  const phases = { config: phaseStatus("config"), schedules: phaseStatus("schedules") };
  const status: Status = Object.values(phases).includes("blocked") ? "blocked"
    : Object.values(phases).includes("ready") ? "ready" : "unchanged";
  const larkReply = record(record(record(current.config.mentions).reply).lark);
  const warnings = preset.modules.includes("mentions") && [larkReply.group, larkReply.p2p].some(v => v === "auto" || v === "draft")
    ? ["existing-reply-authorization"] as const : [];
  basis.push(warnings.length > 0);
  return {
    presetId, status, phases, requiresRestart: status === "ready" && changes.some(c => c.phase === "config" && c.path !== "presetId"),
    configPatch, schedules: scheduleChanges, skipped, changes, conflicts,
    revision: createHash("sha256").update(JSON.stringify(basis)).digest("hex"),
    channels: (preset.channels ?? []).map(id => ({ id, connected: current.connectedChannels?.includes(id) ?? false })),
    warnings,
  };
}
