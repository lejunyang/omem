import { z } from "zod";

// 整理标签页：omem 和扩展共用的形状。扩展直接引用这个文件（和登录态的约定一样），
// 所以这里只放类型、校验和不依赖运行环境的小函数。设计见 docs/v2/adapters/browser-extension.md 第十节。

export const TABS_CAPABILITY = "bridge-v1:tabs";

/** 一次最多交给助手多少个标签页：再多的由扩展先按最近访问排序截断，并在快照里说明截了多少。 */
export const TAB_SNAPSHOT_LIMIT = 300;

const tabId = z.number().int().nonnegative();
export const tabGroupColors = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] as const;
export const tabGroupColorSchema = z.enum(tabGroupColors);

/** 扩展交出去的一个标签页。地址先过遮盖；本人选了“只发站点”时 url 只有来源（协议、主机、端口）。 */
export const tabInfoSchema = z.object({
  tabId,
  windowId: z.number().int(),
  index: z.number().int().nonnegative(),
  title: z.string().max(300),
  url: z.string().max(2048),
  host: z.string().max(256),
  pinned: z.boolean(),
  active: z.boolean(),
  audible: z.boolean(),
  discarded: z.boolean(),
  /** 已在哪个分组里（浏览器的分组 id 和名字），没有分组就不带。 */
  group: z.object({ id: z.number().int(), title: z.string().max(120), color: tabGroupColorSchema.optional() }).optional(),
  /** 最后一次切到它是多少分钟前；浏览器没给时不带。 */
  idleMinutes: z.number().int().nonnegative().optional(),
  /** 和它地址完全相同的其他标签页（遮盖前比较），用来提示重复。 */
  duplicateOf: tabId.optional(),
}).strict();

export const tabSnapshotSchema = z.object({
  takenAt: z.number().int(),
  tabs: z.array(tabInfoSchema).max(TAB_SNAPSHOT_LIMIT),
  /** 因为超过上限没带上的个数。 */
  omitted: z.number().int().nonnegative(),
  /** 扩展跳过的页面数量；旧版扩展可不带。 */
  skipped: z.object({ incognito: z.number().int().nonnegative(), nonHttp: z.number().int().nonnegative() }).strict().optional(),
  /** 地址给到什么程度：redacted 是遮盖后的完整地址，origin 是只有站点。 */
  urls: z.enum(["redacted", "origin"]),
}).strict();

const reason = z.string().trim().max(200);
/** 一份整理方案。每个标签页最多出现在 close 和 stash 中的一处；groups 之间不重叠。 */
export const tabPlanSchema = z.object({
  groups: z.array(z.object({
    title: z.string().trim().min(1).max(60),
    color: tabGroupColorSchema.optional(),
    tabIds: z.array(tabId).min(1).max(TAB_SNAPSHOT_LIMIT),
  }).strict()).max(40),
  close: z.array(z.object({ tabId, reason }).strict()).max(TAB_SNAPSHOT_LIMIT),
  stash: z.array(z.object({
    name: z.string().trim().min(1).max(60),
    tabIds: z.array(tabId).min(1).max(TAB_SNAPSHOT_LIMIT),
    reason: reason.optional(),
  }).strict()).max(40),
  /** 给本人看的一两句总说明。 */
  note: z.string().trim().max(500).optional(),
}).strict();

export type TabInfo = z.infer<typeof tabInfoSchema>;
export type TabSnapshot = z.infer<typeof tabSnapshotSchema>;
export type TabPlan = z.infer<typeof tabPlanSchema>;
export type TabGroupColor = z.infer<typeof tabGroupColorSchema>;

/** 方案和快照对不上的地方。空数组表示可以交给本人看。 */
export function tabPlanProblems(plan: TabPlan, snapshot: TabSnapshot): string[] {
  const known = new Set(snapshot.tabs.map(tab => tab.tabId));
  const problems: string[] = [];
  const leaving = new Map<number, string>();
  const note = (id: number, where: string) => {
    if (!known.has(id)) problems.push(`${where} 里的标签页 ${id} 不在这次的清单里`);
    const before = leaving.get(id);
    if (before) problems.push(`标签页 ${id} 同时出现在 ${before} 和 ${where}`);
    else leaving.set(id, where);
  };
  for (const item of plan.close) note(item.tabId, "close");
  for (const set of plan.stash) for (const id of set.tabIds) note(id, "stash");
  const grouped = new Map<number, string>();
  for (const group of plan.groups) for (const id of group.tabIds) {
    if (!known.has(id)) problems.push(`分组「${group.title}」里的标签页 ${id} 不在这次的清单里`);
    const before = grouped.get(id);
    if (before && before !== group.title) problems.push(`标签页 ${id} 同时在分组「${before}」和「${group.title}」里`);
    grouped.set(id, group.title);
    if (leaving.has(id)) problems.push(`标签页 ${id} 既要进分组「${group.title}」又要${leaving.get(id) === "close" ? "关掉" : "收起"}`);
  }
  return problems.slice(0, 20);
}

/** 默认不替本人勾上的：固定的、正在出声的、各窗口当前看着的。方案里可以提，执行前要本人自己勾。 */
export function tabNeedsExplicitChoice(tab: Pick<TabInfo, "pinned" | "active" | "audible">): boolean {
  return tab.pinned || tab.active || tab.audible;
}

/** 扩展执行一份方案后的结果：只有数量和没做成的原因，不带地址。 */
export const tabApplyResultSchema = z.object({
  grouped: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  stashed: z.number().int().nonnegative(),
  skipped: z.array(z.object({
    tabId,
    why: z.enum(["gone", "navigated", "unchecked", "protected", "failed"]),
  }).strict()).max(TAB_SNAPSHOT_LIMIT),
  /** 本人对整份方案的处理：照做、改过再做、没采纳、还没处理。 */
  decision: z.enum(["applied", "edited", "dismissed", "pending"]),
  /** 扩展的可恢复问题；不含地址，旧版扩展可不带。 */
  warnings: z.array(z.enum(["tab_groups_permission_required", "stash_full", "stash_group_full", "storage_failed"])).optional(),
}).strict();
export type TabApplyResult = z.infer<typeof tabApplyResultSchema>;
