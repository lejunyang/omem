export type ClassOrder = "choose" | "fixed";
/** `lend`: members' runs of the class try `use` on the owner's logins before their own. */
export type ClassRule = { use: string[]; deny: string[]; order: ClassOrder; strict: boolean; lend?: boolean; memberOwn?: boolean; said: { text: string; at: string }[] };
export type Category = { name: string; description: string };
export type CategoryRoute = { id: string; home: string; name?: string };
export type Policy = { deny: string[]; classes: Partial<Record<string, ClassRule>>; categories?: Record<string, Category>; assign?: Record<string, string> };
export type RunClassInfo = Category & { builtin?: boolean; original?: Category; kinds: string[]; roles: string[]; order: ClassOrder };
export type PolicyUsage = { class: string; route?: string; profile: string; model?: string; effort?: string; count: number };
export type CategoryView = { routes?: CategoryRoute[]; classes: Record<string, RunClassInfo>; policy: Policy; usage: PolicyUsage[] };

export type PolicyDraft = Policy & { categories: Record<string, Category>; assign: Record<string, string> };

export function copyPolicy(p: Policy): PolicyDraft {
  return JSON.parse(JSON.stringify({ deny: p.deny, classes: p.classes, categories: p.categories ?? {}, assign: p.assign ?? {} }));
}

export const categoryIds = (view: CategoryView, draft: PolicyDraft) =>
  [...new Set([...Object.keys(view.classes).filter(id => view.classes[id].builtin !== false), ...Object.keys(draft.categories)])];

export function moveSource(draft: PolicyDraft, route: CategoryRoute, destination: string) {
  if (destination === route.home) delete draft.assign[route.id];
  else draft.assign[route.id] = destination;
}

export function removeCategory(draft: PolicyDraft, id: string) {
  delete draft.categories[id];
  delete draft.classes[id];
  for (const [key, target] of Object.entries(draft.assign)) if (target === id) delete draft.assign[key];
}

export const categoryInfo = (view: CategoryView, draft: PolicyDraft, id: string) =>
  draft.categories[id] ?? view.classes[id]?.original ?? view.classes[id];

export function validateNames(view: CategoryView, draft: PolicyDraft) {
  const seen = new Set<string>();
  for (const id of categoryIds(view, draft)) {
    const name = categoryInfo(view, draft, id).name.trim();
    if (!name) return "请填写类别名称";
    if (seen.has(name.toLowerCase())) return "类别名称重复了，请修改「" + name + "」";
    seen.add(name.toLowerCase());
  }
  return "";
}

/** Entries pinned by a profile or a rule have no route. Moving a source leaves those entries alone. */
export function previewUsage(view: CategoryView, draft: PolicyDraft, outside: (policy: Policy, id: string, ai: PolicyUsage) => boolean) {
  const homes = new Map(view.routes?.map(r => [r.id, r.home]));
  const byCategory = new Map<string, Map<string, PolicyUsage>>();
  const target = (p: Policy, u: PolicyUsage) => u.route ? p.assign?.[u.route] ?? homes.get(u.route) ?? u.class : u.class;
  let moved = 0, excluded = 0, restored = 0;
  for (const u of view.usage) {
    const before = target(view.policy, u), after = target(draft, u);
    if (before !== after) moved += u.count;
    const wasOut = outside(view.policy, before, u), nowOut = outside(draft, after, u);
    if (!wasOut && nowOut) excluded += u.count;
    if (wasOut && !nowOut) restored += u.count;
    const used = byCategory.get(after) ?? new Map<string, PolicyUsage>();
    const key = JSON.stringify([u.profile, u.model, u.effort]);
    used.set(key, { ...u, class: after, count: (used.get(key)?.count ?? 0) + u.count });
    byCategory.set(after, used);
  }
  const summary = [moved && moved + " 次会移到别类", excluded && excluded + " 次原来的 AI 会超出范围", restored && restored + " 次原来的 AI 会重新可用"].filter(Boolean);
  return {
    summary: summary.length ? "按近 7 天的选型估算，" + summary.join("，") : "",
    usage: (id: string) => Array.from(byCategory.get(id)?.values() ?? []).sort((a, b) => b.count - a.count),
  };
}
