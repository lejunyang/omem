import type { Policy } from "./ai-policy-schema.ts";
import { classIds, runClass, runClasses, type BuiltinClass, type RunClass } from "../run/run-classes.ts";
import { HttpError } from "../../../core/util.ts";

/** One kind can be started in several ways. Keep these routes independent of titles, prompts and rule names. */
const variants = {
  "agent:background": { home: "background", name: "例行后台交办" },
  "agent:rule": { home: "alerts", name: "事件触发的交办" },
  "agent:schedule": { home: "scheduled", name: "定时触发的交办" },
  "agent:peer": { home: "peer", name: "设备交给助手的任务" },
  "ask:watch": { home: "watch", name: "无人参与的关注会话" },
} as const;
const routes = new Map<string, BuiltinClass>(classIds.flatMap(id => runClasses[id].kinds.map(k => [k, id] as const)));
for (const [id, v] of Object.entries(variants)) routes.set(id, v.home);
export const categoryRoutes = [...routes].map(([id, home]) => ({
  id, home, name: id === "agent" ? "主动交办" : variants[id as keyof typeof variants]?.name,
}));

export function isBuiltinClass(id?: string): id is BuiltinClass {
  return !!id && Object.hasOwn(runClasses, id);
}
export function categoryName(policy: Policy, id: RunClass) {
  return policy.categories?.[id]?.name ?? (isBuiltinClass(id) ? runClasses[id].name : "已删除的类别");
}
export function requireCategory(policy: Policy, id: RunClass) {
  if (!isBuiltinClass(id) && !policy.categories?.[id]) throw new HttpError(400, "找不到任务类别，请重新选择");
}
export function categoryCatalog(policy: Policy) {
  const ids = [...new Set<RunClass>([...classIds, ...Object.keys(policy.categories ?? {}) as RunClass[]])];
  return Object.fromEntries(ids.map(id => {
    const base = isBuiltinClass(id) ? runClasses[id] : undefined;
    const meta = policy.categories?.[id] ?? base!;
    return [id, {
      name: meta.name, description: meta.description, builtin: !!base, roles: base?.roles ?? [],
      ...(base && meta !== base ? { original: { name: base.name, description: base.description } } : {}),
      kinds: categoryRoutes.filter(r => (policy.assign?.[r.id] ?? r.home) === id).map(r => r.id),
      order: policy.classes[id]?.order ?? (id === "coding" || id === "review" ? "fixed" : "choose"),
    }];
  }));
}

export type TaskOrigin = { route?: string; category?: RunClass };
export function ruleOrigin(event: string, category?: RunClass): TaskOrigin {
  return { route: event === "schedule" ? "agent:schedule" : "agent:rule", category };
}
export function taskOrigin(kind: string | undefined, input: Record<string, unknown>): TaskOrigin | undefined {
  if (kind !== "agent") return;
  const rule = input.rule as { event?: string; category?: RunClass } | undefined;
  if (rule) return ruleOrigin(rule.event ?? "", rule.category);
  if (input.fromPeer) return { route: "agent:peer" };
  if (input.backgroundAgent || input.routine || input.lineNextAuto || input.lineWrapUp || input.metricCollect) return { route: "agent:background" };
}

/** Changing a routing rule must not change operational privileges (cloud access, coding, etc.). */
export function resolveCategory(policy: Policy, kind?: string, role?: string, declared?: RunClass, origin?: TaskOrigin) {
  const standard = runClass(kind, role, isBuiltinClass(declared) ? declared : undefined);
  if (!standard) return;
  const route = origin?.route ?? kind;
  const supervised = role === "supervisor" && kind !== "supervise";
  const purpose = isBuiltinClass(declared) || supervised ? standard : routes.get(route ?? "") ?? standard;
  const explicit = origin?.category ?? declared;
  const mapped = !explicit && route && !supervised ? policy.assign?.[route] : undefined;
  const classId = explicit ?? mapped ?? purpose;
  requireCategory(policy, classId);
  return { classId, purpose, className: categoryName(policy, classId), route: explicit || supervised ? undefined : route };
}
