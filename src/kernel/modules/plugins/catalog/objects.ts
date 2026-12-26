import { sha256 } from "../../../../core/util.ts";
import type { PluginCreateField, PluginObject, PluginObjectAction } from "../types.ts";
import type { ToolContext } from "../../../tools/context.ts";

/** Both in-process definitions and IPC proxies use this registry. */
export type RegisteredObject = Omit<PluginObject, "match"> & { plugin: string; match(url: string): string | null | Promise<string | null> };
const objects = new Map<string, RegisteredObject>();
/** 一张单子的编号，由全名和键算出来，各台设备上一样。 */
export const objectId = (kind: string, key: string) => `fo_${sha256(JSON.stringify([kind, key]))}`;
/** 插件写的类型补成全名：不带前缀的是它自己的，`of` 是写它的那种单子。 */
export const fullKind = (of: string, kind: string) => (kind.includes(":") ? kind : `${of.split(":")[0]}:${kind}`);
const FIELD_TYPES = ["text", "textarea", "number", "date", "choice"], FIELD_FROM = ["title", "detail", "done", "due", "owner", "requester", "branch", "repo"];
function validateField(f: PluginCreateField, seen: Set<string>) {
  if (typeof f?.id !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(f.id) || f.id === "idempotency_key") throw new Error(`建单字段 id 不合法：${f?.id}`);
  if (seen.has(f.id)) throw new Error(`建单字段重复：${f.id}`);
  seen.add(f.id);
  if (typeof f.label !== "string" || !f.label.trim() || f.label.length > 40) throw new Error(`建单字段 ${f.id} 要有 40 字以内的名称`);
  if (!FIELD_TYPES.includes(f.type)) throw new Error(`建单字段 ${f.id} 的 type 只能是 ${FIELD_TYPES.join("、")}`);
  if (f.from !== undefined && !FIELD_FROM.includes(f.from) && !/^object:[a-z][a-z0-9-]*$/.test(f.from)) throw new Error(`建单字段 ${f.id} 的 from 不认识：${f.from}`);
  if (f.type !== "choice") return;
  const options = f.options ?? [];
  if (options.length < 2 || options.length > 12 || options.some((o) => typeof o?.value !== "string" || !o.value || typeof o.label !== "string" || !o.label.trim())
    || new Set(options.map((o) => o.label)).size < options.length) throw new Error(`建单字段 ${f.id} 是 choice，要有 2 到 12 个名称不同的选项`);
  if (f.default !== undefined && !options.some((o) => o.value === f.default)) throw new Error(`建单字段 ${f.id} 的默认值不在选项里`);
}
export function validateObject(def: Pick<PluginObject, "kind" | "label" | "statuses" | "final" | "poll" | "actions" | "create" | "shipped" | "signals" | "follows"> & { assess?: unknown }) {
  if (!/^[a-z][a-z0-9-]*$/.test(def.kind)) throw new Error(`对象 kind 不合法：${def.kind}`);
  if (def.statuses && Object.hasOwn(def.statuses, "updated")) throw new Error("对象状态不能叫 updated：它留给“有更新”（修订变了）");
  if (!def.label?.trim() || !def.statuses || !Object.keys(def.statuses).length || Object.values(def.statuses).some((s) => typeof s !== "string" || !s.trim())) throw new Error("对象 statuses 不能为空，状态要有名称");
  if (!Array.isArray(def.final) || def.final.some((s) => !Object.hasOwn(def.statuses, s))) throw new Error("对象 final 必须都在 statuses 里");
  if (def.poll && (!Number.isFinite(def.poll.minutes) || def.poll.minutes < 1)) throw new Error("对象 poll.minutes 最短 1 分钟");
  if (!!def.assess !== !!Object.keys(def.signals ?? {}).length) throw new Error("对象的 assess 要和 signals 一起声明：会给哪几种提醒");
  for (const [id, name] of Object.entries(def.signals ?? {})) if (!/^[a-z][a-z0-9-]{0,31}$/.test(id) || typeof name !== "string" || !name.trim() || name.length > 20) throw new Error(`对象的提醒 ${id} 不合法：id 用小写字母、数字和短横线，名称 20 字以内`);
  if (def.follows !== undefined && (!Array.isArray(def.follows) || def.follows.some((k) => typeof k !== "string" || !/^(?:[a-z][a-z0-9-]*:)?[a-z][a-z0-9-]*$/.test(k) || k === def.kind))) throw new Error("对象 follows 要列出往下跟的几种单子：本插件的写 kind，别的插件的写全名，不能是它自己");
  if (def.actions !== undefined && !Array.isArray(def.actions)) throw new Error("对象 actions 要是数组");
  const ids = new Set<string>();
  for (const a of def.actions ?? []) {
    if (!a || typeof a.id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(a.id)) throw new Error(`对象动作 id 不合法：${a?.id}`);
    if (ids.has(a.id)) throw new Error(`对象动作重复：${a.id}`);
    ids.add(a.id);
    if (typeof a.label !== "string" || !a.label.trim() || a.label.length > 20) throw new Error(`对象动作 ${a.id} 要有 20 字以内的名称`);
    if (typeof a.tool !== "string" || !a.tool) throw new Error(`对象动作 ${a.id} 要写对应的工具`);
    if (a.arg !== undefined && (typeof a.arg !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(a.arg))) throw new Error(`对象动作 ${a.id} 的 arg 不合法`);
    if (a.statuses !== undefined && (!Array.isArray(a.statuses) || a.statuses.some((s) => !Object.hasOwn(def.statuses, s)))) throw new Error(`对象动作 ${a.id} 的 statuses 必须都在 statuses 里`);
    if (a.confirm !== undefined && (typeof a.confirm !== "string" || a.confirm.length > 300)) throw new Error(`对象动作 ${a.id} 的 confirm 最多 300 字`);
    if (a.to !== undefined && !Object.hasOwn(def.statuses, a.to)) throw new Error(`对象动作 ${a.id} 的 to 要在 statuses 里`);
  }
  if (def.shipped !== undefined && (!Array.isArray(def.shipped) || def.shipped.some((s) => !def.final.includes(s)))) throw new Error("对象 shipped 必须都在 final 里");
  if (def.create !== undefined) {
    if (typeof def.create?.tool !== "string" || !Array.isArray(def.create.fields) || !def.create.fields.length || def.create.fields.length > 20) throw new Error("对象 create 要写工具和 1 到 20 个字段");
    if (def.create.find !== undefined && typeof def.create.find !== "function") throw new Error("对象 create 的 find 要是函数");
    const seen = new Set<string>();
    for (const f of def.create.fields) validateField(f, seen);
  }
}
export function registerObject(plugin: string, def: Omit<RegisteredObject, "plugin">) {
  validateObject(def);
  const kind = `${plugin}:${def.kind}`;
  if (objects.has(kind)) throw new Error(`对象类型重复注册：${kind}`);
  if (typeof def.match !== "function" || typeof def.read !== "function") throw new Error("对象需要 match 和 read");
  // An action is one of this plugin's own tools: a button never reaches another plugin's code.
  for (const a of def.actions ?? []) if (!a.tool.startsWith(`${plugin}_`)) throw new Error(`对象动作 ${a.id} 的工具要是本插件的（以 ${plugin}_ 开头）：${a.tool}`);
  if (def.create && !def.create.tool.startsWith(`${plugin}_`)) throw new Error(`建单的工具要是本插件的（以 ${plugin}_ 开头）：${def.create.tool}`);
  const actions = (def.actions ?? []).map((a): PluginObjectAction => ({ id: a.id, label: a.label.trim(), tool: a.tool, ...(a.arg ? { arg: a.arg } : {}), ...(a.statuses ? { statuses: [...a.statuses] } : {}), ...(a.confirm ? { confirm: a.confirm } : {}), ...(a.to ? { to: a.to } : {}), ...(a.ships ? { ships: true as const } : {}) }));
  const entry = { ...def, statuses: { ...def.statuses }, final: [...def.final], follows: (def.follows ?? []).map((k) => fullKind(kind, k)), actions, plugin, kind, poll: { minutes: def.poll?.minutes ?? 15 } };
  objects.set(kind, entry);
  return () => { if (objects.get(kind) === entry) objects.delete(kind); };
}
export const pluginObjectKind = (kind: string) => objects.get(kind);
export const pluginObjectKinds = () => [...objects.values()];

/** A plugin tool that makes or changes an outside object, whichever plugin's; null for any other tool. */
export function pluginChange(tool: string): { ships: boolean } | null {
  for (const def of objects.values()) {
    if (def.create?.tool === tool) return { ships: false };
    const action = def.actions?.find((a) => a.tool === tool);
    if (action) return { ships: !!action.ships };
  }
  return null;
}

/** The object kind and action a plugin tool stands for, if any (the first kind declaring it). */
export function objectActionOf(plugin: string, tool: string): { def: RegisteredObject; action: PluginObjectAction } | null {
  for (const def of objects.values()) {
    if (def.plugin !== plugin) continue;
    const action = def.actions?.find((a) => a.tool === tool);
    if (action) return { def, action };
  }
  return null;
}

/**
 * A plugin tool's handler, as the host registers it: when the tool is an object action, every call
 * (a button on the item page, an agent's call, an approved call running later) is written to
 * audit_events and the object is read again right after (src/loops/flows/object-actions.ts). Which
 * tools are actions is looked up at call time, so an object declared after its tool still counts.
 */
export function withObjectActions(plugin: string, tool: string, handler: (ctx: ToolContext, args: Record<string, unknown>) => string | Promise<string>, audited = false) {
  return async (ctx: ToolContext, args: Record<string, unknown>) => {
    const found = objectActionOf(plugin, tool);
    if (!found && audited) return auditedCall(plugin, tool, ctx, args, handler);
    if (!found) return handler(ctx, args);
    const { actionTarget, afterAction } = await import("../../../../loops/flows/object-actions.ts");
    const target = await actionTarget(ctx, found.def, found.action, args);
    let text = "";
    let error: unknown = null;
    try {
      text = String(await handler(ctx, args));
    } catch (e) {
      error = e;
    }
    const note = await afterAction(ctx, found.def, found.action, target, error ? { ok: false, text: (error as Error).message ?? String(error) } : { ok: true, text });
    if (error) throw error;
    return text + note;
  };
}

/** Arguments that carry prose (a body, a comment, notes): left out of the audit row, only their length kept. */
const PROSE = /^(body|text|message|content|notes?|comments?|description|inputs)$/i;

/**
 * What a write call was about, for its audit row: the short arguments (the repository, the pull
 * request, the branch), never the prose it wrote.
 */
export function auditArgs(args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (PROSE.test(k)) { out[k] = typeof v === "string" ? `（${v.length} 字）` : Array.isArray(v) ? `（${v.length} 项）` : "（略）"; continue; }
    if (typeof v === "string") out[k] = v.length > 120 ? `${v.slice(0, 119)}…` : v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) out[k] = v.slice(0, 20);
  }
  return out;
}

/**
 * A built-in plugin's write tool (a pull request opened, a branch deleted on a platform as the
 * caller): every call, done or refused, is one audit_events row — who, which tool, what it was
 * about, the result in a line. Object actions are audited as such instead (object-actions.ts).
 */
async function auditedCall(plugin: string, tool: string, ctx: ToolContext, args: Record<string, unknown>, handler: (ctx: ToolContext, args: Record<string, unknown>) => string | Promise<string>) {
  let text = "";
  let error: unknown = null;
  try {
    text = String(await handler(ctx, args));
  } catch (e) {
    error = e;
  }
  try {
    const { audit } = await import("../../../identity/permissions.ts");
    const { OWNER } = await import("../../../../core/users.ts");
    const said = (error ? (error as Error).message ?? String(error) : text).replace(/\s+/g, " ").trim();
    // Written with someone else's connection shared with the caller: the row names its owner too.
    const { sharedUsesOf } = await import("../../../identity/connections/connection-sharing.ts");
    const shared = sharedUsesOf(ctx);
    await audit(ctx.app, ctx.userId, "plugin.tool.write", tool, {
      plugin,
      by: ctx.actor,
      ...(shared.length ? { connectionOwner: shared[0].owner, sharedConnections: shared } : {}),
      ...(ctx.actor === "agent" ? { agent: ctx.spec ?? ctx.role ?? "assistant", run: ctx.runId, approved: !!ctx.approved } : {}),
      args: auditArgs(args),
      ok: !error,
      result: said.length > 200 ? `${said.slice(0, 199)}…` : said,
    });
    // The run shows it too, among its steps: what was written where, done or refused.
    if (ctx.runId) {
      const { addRunEvent } = await import("../../../agent/run/runs.ts");
      await addRunEvent(ctx.app, ctx.runId, "status", { text: `${tool}${error ? " 没写成" : " 已写入"}：${said.length > 160 ? `${said.slice(0, 159)}…` : said}`, write: { plugin, tool, ok: !error } });
    }
  } catch (e) {
    console.warn(`[omem] ${tool} 没有写进审计：${(e as Error).message}`);
  }
  if (error) throw error;
  return text;
}
