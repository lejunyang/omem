import { afterEach, expect, it } from "vitest";
import { presetScheduleDefinition, presets, previewPreset } from "../../../src/app/presets.ts";
import { configSchema } from "../../../src/core/config.ts";
import { contextDeclarations } from "../../../src/kernel/modules/context-registry.ts";
import { contextActive, contextState } from "../../../src/kernel/modules/context-state.ts";
import { enabledModules, syncModules } from "../../../src/kernel/modules/host.ts";
import { moduleEnabled } from "../../../src/kernel/modules/switch.ts";
import { defaultSchedule } from "../../../src/kernel/runs/scheduler.ts";

afterEach(() => syncModules({}));

const modules = (disabled: string[] = []) => ({ modules: { disabled } });
const applyForTest = (value: unknown, patch: unknown): unknown => {
  if (patch === undefined) return value;
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const current = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  return { ...current, ...Object.fromEntries(Object.entries(patch).map(([key, next]) => [key, applyForTest(current[key], next)])) };
};

it.each([
  { id: "personal-notes", on: [], off: ["intake", "mentions", "coding", "topics"], jobs: [] },
  { id: "team-development", on: ["coding", "designs", "intake", "situations", "topics"], off: ["studies", "learn", "mentions"], jobs: ["wiki-coverage", "wiki-resolve", "memory-review", "memory-organize", "work-state", "item-sweep", "heartbeat", "repo-sync", "topic-checks"] },
  { id: "on-call", on: ["mentions", "intake", "situations", "supervise", "metrics", "topics"], off: ["flows", "coding", "studies", "designs"], jobs: ["heartbeat", "item-sweep", "memory-review", "wiki-resolve", "work-state", "topic-checks"] },
])("$id 只有本版明确的业务模块和后台任务，走正式有效集合", ({ id, on, off, jobs }) => {
  const template = presets.find(p => p.id === id)!;
  const plan = previewPreset(id, { config: {}, schedules: [] });
  expect(plan.status).toBe("ready");
  expect(plan.conflicts).toEqual([]);
  expect(plan.schedules.filter(s => s.nextEnabled).map(s => s.id).sort()).toEqual(jobs.sort());
  expect(plan.schedules.every(s => s.expectedEnabled === null && !!presetScheduleDefinition(s.id))).toBe(true);
  for (const keep of ["sources", "search", "asks"]) expect(template.context).toContain(keep);
  syncModules(configSchema.parse(plan.configPatch));
  // 预览不依赖进程已经启了这些模块；实际关停后也能重新预览。
  expect(previewPreset(id, { config: {}, schedules: [] }).revision).toBe(plan.revision);
  for (const m of on) expect(moduleEnabled(m)).toBe(true);
  for (const m of off) expect(moduleEnabled(m)).toBe(false);
  expect(enabledModules().filter(m => !["lark","telegram","onebot"].includes(m.id)).map(m => m.id).sort()).toEqual([...template.modules].sort());
  expect(contextDeclarations().map(c => c.declaration.id).filter(contextActive).sort()).toEqual([...template.context].sort());
  expect(contextState().refused).toEqual([]);
  if (id === "on-call") expect(configSchema.parse(plan.configPatch).replies.outcome.review.enabled).toBe(false);
  if (id === "personal-notes") expect(configSchema.parse(plan.configPatch)).toMatchObject({
    embeddings: { provider: "none" }, rerank: { enabled: false }, memory: { review: { enabled: false } }, notes: { review: { enabled: false } },
  });
});

it("旧库只计划列出的叶子设置和官方定时行，已配置值的冲突可见，不改连接、同 kind 自建或权限", () => {
  const config = {
    modules: { disabled: ["lark", "future-feature", "intake"] },
    context: { disabled: ["future-kind", "chats"] },
    embeddings: { provider: "api", keyRef: "secret-ref-for-fixture", model: "保留模型" },
    memory: { review: { enabled: true, batch: 73 } },
    members: { ownerSeesPersonal: false },
    lark: { appSecret: "secret-for-fixture" }, telegram: { botToken: "secret-token-for-fixture" },
    mentions: { reply: { lark: { p2p: "auto" } }, guidance: "内部信息" },
  };
  const rows = [
    { id: "heartbeat", kind: "heartbeat", enabled: true, cron: "0 11 * * 1-5", lastRunAt: "2026-12-18" },
    { id: "manual-patrol", kind: "heartbeat", enabled: true },
    { id: "holiday-refresh", kind: "holiday-refresh", enabled: true },
    { id: "peer-backup", kind: "peer-backup", enabled: true },
    { id: "lark-curate", kind: "lark-curate", enabled: true },
  ];
  const input = { config, schedules: rows };
  const before = structuredClone(input);
  const p = previewPreset("personal-notes", input);
  expect(input).toEqual(before);
  expect(p.channels).toEqual([]);
  expect(p.configPatch.modules?.disabled).toEqual(expect.arrayContaining(["lark", "future-feature"]));
  expect(p.configPatch.context?.disabled).toContain("future-kind");
  expect(p.conflicts).toContainEqual({ phase: "config", path: "embeddings.provider", code: "override", blocking: false });
  expect(p.conflicts).toContainEqual({ phase: "schedules", path: "heartbeat", code: "override", blocking: false });
  expect(p.schedules.find(s => s.id === "heartbeat")).toEqual({ id: "heartbeat", kind: "heartbeat", expectedEnabled: true, nextEnabled: false });
  for (const id of rows.slice(1).map(r => r.id)) expect(p.schedules.some(s => s.id === id)).toBe(false);
  for (const id of rows.slice(2).map(r => r.id)) expect(presetScheduleDefinition(id)).toBeUndefined();
  const applied = applyForTest(config, p.configPatch);
  expect(applied).toMatchObject({
    embeddings: { provider: "none", keyRef: config.embeddings.keyRef, model: config.embeddings.model },
    memory: { review: { enabled: false, batch: 73 } },
    members: config.members, lark: config.lark, telegram: config.telegram, mentions: config.mentions,
  });
  expect(JSON.stringify(p)).not.toMatch(/secret-|内部信息|保留模型|0 11 \*/);
  expect(previewPreset("on-call", input).warnings).toEqual(["existing-reply-authorization"]);
  expect(previewPreset("on-call", input).channels).toEqual([{ id: "lark", connected: false }]);
  expect(previewPreset("on-call", { ...input, connectedChannels: ["lark"] }).channels).toEqual([{ id: "lark", connected: true }]);
});

it("revision 绑定预设相关设置和标准行，不绑定未管理配置；同 ID 的异 kind 只跳过该行", () => {
  const config = { ...modules(), embeddings: { provider: "api", keyRef: "fixture-a" } };
  const input = { config, schedules: [{ id: "heartbeat", kind: "heartbeat", enabled: true }] };
  const p = previewPreset("personal-notes", input);
  expect(previewPreset("personal-notes", { ...input, config: { ...config, embeddings: { ...config.embeddings, keyRef: "fixture-b" } } }).revision).toBe(p.revision);
  expect(previewPreset("personal-notes", { ...input, config: { ...config, embeddings: { provider: "local" } } }).revision).not.toBe(p.revision);
  expect(previewPreset("personal-notes", { ...input, schedules: [{ ...input.schedules[0], enabled: false }] }).revision).not.toBe(p.revision);
  const bad = previewPreset("personal-notes", { ...input, schedules: [{ ...input.schedules[0], kind: "rule" }] });
  expect(bad.status).toBe("ready");
  expect(bad.conflicts).toContainEqual({ phase: "schedules", path: "heartbeat", code: "schedule-kind", blocking: false });
  expect(bad.skipped).toEqual([{ id: "heartbeat", reason: "definition-changed" }]);
  expect(bad.schedules.some(s => s.id === "heartbeat")).toBe(false);
  expect(() => previewPreset("invented", input)).toThrow("没有这个预设");
  const invalid = previewPreset("team-development", { ...input, config: { embeddings: { provider: "fixture-sensitive-invalid" } } });
  expect(invalid.status).toBe("blocked");
  expect(JSON.stringify(invalid)).not.toContain("fixture-sensitive-invalid");
});

it("预设应用为一次行为，应用同一计划即无变化；未应用不会影响已加载开关", () => {
  const p = previewPreset("on-call", { config: {}, schedules: [] });
  expect(moduleEnabled("coding")).toBe(true);
  expect(defaultSchedule("review-thread-sync")).toBeDefined();
  const rows = p.schedules.map(s => ({ id: s.id, kind: s.kind, enabled: s.nextEnabled }));
  const applied = p.configPatch;
  const second = previewPreset("on-call", { config: applied, schedules: rows });
  expect(second).toMatchObject({ status: "unchanged", requiresRestart: false, schedules: [], configPatch: {} });
  const revived = { ...applied, context: { disabled: applied.context!.disabled.filter(id => id !== "requirements") } };
  syncModules(configSchema.parse(revived));
  expect(contextActive("requirements")).toBe(true);
});
