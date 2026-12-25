// Extension contracts and ordering for the data page and the morning digest.
import type { App } from "../../core/app.ts";
import type { z } from "zod";
import type { insightFilters } from "./filters.ts";
import type { Metric, RecordRef, Section, SectionFilter } from "./types.ts";
import { extensions, registeredExtensions } from "../../kernel/modules/extension-points.ts";
import { modules, onModuleSync } from "../../kernel/modules/sync.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export const INSIGHT_SECTION_IDS = ["usage", "coverage", "shield", "notices", "others", "quality", "delivery", "flows", "study", "knowledge", "distill", "tokens", "sends", "yield", "cost"] as const;
export const LEARNING_DIGEST_PART_IDS = ["sweep", "changes", "memories", "wiki", "cases", "miss-leads", "retrieval"] as const;
export type NormalFilters = z.output<typeof insightFilters> & { from: string; to: string; start: string; end: string; days: number };
export type RunRow = {
  id: string; created_at: string; kind: string; status: string; space_id: string | null; user_id: string | null; trigger_by: string | null;
  profile_id: string | null; ai: string | null; started_at: string | null; finished_at: string | null; roles: string | null;
  spec: string | null; via: string | null; place: string | null; bot: string | null; root: string | null; applied: string | null; discarded: string | null;
  verdict: string | null; triage: string | null; handled: string | null; joined: string | null; quiet: number; waited: number | null;
};
/** `params`: this section's own filters as the request gave them (checked against its `filters`; absent ones are the first choice). */
export type InsightContext = {
  app: App; viewer: string; f: NormalFilters; runs: RunRow[]; params: Record<string, string>;
  metric(key: string, label: string, value: number | null, records: RecordRef[], unit?: string, note?: string, cell?: Metric["cell"]): Metric;
  refs(runs: RunRow[]): RecordRef[];
};
/** `filters`: the section's own filters, shown in its head (types.ts SectionFilter); `group`: where the page lists it, else with its anchor. */
export type InsightSection = { id: string; title: string; description: string; after?: string; group?: string; filters?: SectionFilter[]; build(c: InsightContext): Section };
export type LearningDigestPart = { id: string; after?: string; build(app: App, since: string, until: string): { text: string; counts?: Record<string, number> } | null };

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { insightSections: InsightSection; learningDigestParts: LearningDigestPart }
}

type Point = "insightSections" | "learningDigestParts";
function contributions<K extends Point>(point: K) {
  const known = modules();
  const byId = new Map(known.map(m => [m.id, m]));
  return [
    ...known.flatMap(m => (m.extends?.[point] ?? []).map(handler => ({ module: m.id, label: m.label, handler }))),
    ...registeredExtensions(point).filter(r => byId.has(r.module)).map(r => ({ ...r, label: byId.get(r.module)!.label })),
  ];
}

let revision = 0;
onModuleSync(() => {
  for (const [point, ids] of [["insightSections", INSIGHT_SECTION_IDS], ["learningDigestParts", LEARNING_DIGEST_PART_IDS]] as const) {
    const seen = new Set<string>(ids);
    for (const { module, handler } of contributions(point)) {
      if (seen.has(handler.id)) throw new Error(`模块 ${module} 的 ${point} id 重复：${handler.id}`);
      seen.add(handler.id);
    }
  }
  revision++;
});

// Resolve anchors across contributions, keeping siblings in registration order.
function insert<T extends { id: string; after?: string }>(builtin: T[], extra: T[]): T[] {
  const children = new Map<string, T[]>();
  const ids = new Set([...builtin, ...extra].map(p => p.id));
  const tails: T[] = [];
  for (const p of extra) {
    if (p.after && ids.has(p.after)) {
      const list = children.get(p.after) ?? []; list.push(p); children.set(p.after, list);
    } else tails.push(p);
  }
  const result: T[] = [];
  const visit = (p: T) => {
    result.push(p);
    for (const child of children.get(p.id) ?? []) visit(child);
  };
  for (const p of [...builtin, ...tails]) visit(p);
  if (result.length !== ids.size) throw new Error("洞察插槽排序成环");
  return result;
}

export const insightCacheKey = () => [revision, ...modules().filter(m => !moduleEnabled(m.id)).map(m => m.id)];

/** A section in its place, built-in or contributed, with what the page needs to list it before it is built. */
export type InsightEntry<C> = { id: string; after?: string; title?: string; description?: string; group?: string; filters?: SectionFilter[]; off?: string; build(c: C, params: Record<string, string>): Section | Promise<Section> };
export function insightEntries<C extends { app: App; viewer: string; f: NormalFilters; runs: RunRow[] }>(
  builtin: { id: string; build(c: C, params: Record<string, string>): Section | Promise<Section> }[],
  metric: (c: C, key: string, label: string, value: number | null, records: RecordRef[], unit?: string, note?: string, cell?: Metric["cell"]) => Metric,
  refs: (runs: RunRow[]) => RecordRef[],
): InsightEntry<C>[] {
  const active = new Set(extensions("insightSections"));
  const extra = contributions("insightSections").map(({ module, label, handler }): InsightEntry<C> => {
    const on = moduleEnabled(module) && active.has(handler);
    return {
      id: handler.id, after: handler.after, title: handler.title, description: handler.description, group: handler.group, filters: handler.filters, ...(on ? {} : { off: module }),
      build(c: C, params: Record<string, string>): Section {
        const base = { id: handler.id, title: handler.title, description: handler.description, metrics: [], charts: [], notes: [] };
        if (!on) return { ...base, off: module, empty: `「${label}」已关闭，这一块不统计；打开后照常统计，原来的记录都在。` };
        try {
          const check = (key: string) => { if (!key.startsWith(`${handler.id}:`)) throw new Error("贡献的数字 key 须以板块 id 开头"); };
          const s = handler.build({ app: c.app, viewer: c.viewer, f: c.f, runs: c.runs, params, refs,
            metric(key, ...args) { check(key); return metric(c, key, ...args); },
          });
          for (const m of [...s.metrics, ...s.charts.flatMap(chart => chart.points ?? [])]) check(m.key);
          return s;
        } catch {
          return { ...base, error: "这部分暂时无法读取，请稍后重试。" };
        }
      },
    };
  });
  return insert<InsightEntry<C>>(builtin, extra);
}

export function insightBuilders<C extends { app: App; viewer: string; f: NormalFilters; runs: RunRow[] }>(
  builtin: ((c: C) => Section | Promise<Section>)[],
  metric: (c: C, key: string, label: string, value: number | null, records: RecordRef[], unit?: string, note?: string, cell?: Metric["cell"]) => Metric,
  refs: (runs: RunRow[]) => RecordRef[],
): ((c: C) => Section | Promise<Section>)[] {
  const entries = insightEntries<C>(builtin.map((build, i) => ({ id: INSIGHT_SECTION_IDS[i], build })), metric, refs);
  return entries.map(e => builtin.find(b => b === (e.build as unknown)) ?? (async (c: C) => await e.build(c, {})));
}

export function appendDigestParts(app: App, since: string, until: string, builtin: { id: string; text: string }[], counts: Record<string, number>): string[] {
  const active = extensions("learningDigestParts");
  const extra = active.map(part => {
    const built = part.build(app, since, until);
    for (const [key, value] of Object.entries(built?.counts ?? {})) {
      if (Object.hasOwn(counts, key)) throw new Error(`学习摘要 counts 键重复：${key}（${part.id}）`);
      counts[key] = value;
    }
    return { id: part.id, after: part.after, text: built?.text ?? "" };
  });
  // Empty built-in parts still anchor contributions.
  return insert<{ id: string; after?: string; text: string }>(LEARNING_DIGEST_PART_IDS.map(id => ({ id, text: builtin.find(p => p.id === id)?.text ?? "" })), extra).map(p => p.text).filter(Boolean);
}
