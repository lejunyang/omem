import { z } from "zod";
import { tabPlanSchema as contractTabPlanSchema, tabGroupColorSchema, tabNeedsExplicitChoice, type TabInfo, type TabPlan, type TabSnapshot } from "../../../../src/adapters/remote/browser/browser-tabs-contract.ts";
export { TABS_CAPABILITY, TAB_SNAPSHOT_LIMIT, tabPlanProblems, tabNeedsExplicitChoice } from "../../../../src/adapters/remote/browser/browser-tabs-contract.ts";
export type { TabInfo, TabSnapshot, TabPlan, TabApplyResult, TabGroupColor } from "../../../../src/adapters/remote/browser/browser-tabs-contract.ts";

export const TAB_SETTINGS_KEY = "omem.tabs.settings";
export const TAB_STASH_KEY = "omem.tabs.stash";
export const TAB_CLOSED_KEY = "omem.tabs.closed";
export const TAB_PROPOSAL_KEY = "omem.tabs.proposal";
// 清单对照表和最近一次撤销记录都只在 session；完整地址从不交给通道。
export const TAB_SNAPSHOTS_KEY = "omem.tabs.snapshots";
export const TAB_LAST_APPLY_KEY = "omem.tabs.lastApply";
export const TAB_AUTO_KEY = "omem.tabs.auto";
export const STASH_LIMIT = 200;
export const STASH_TAB_LIMIT = 300;
export const CLOSED_LIMIT = 500;
export const CLOSED_TTL = 7 * 24 * 60 * 60 * 1000;
/** 共用核对按组名判断重叠；扩展还拦同名组内或同名组之间的重复 id。 */
export const tabPlanSchema = contractTabPlanSchema.superRefine((plan, context) => {
  const seen = new Set<number>();
  for (const group of plan.groups) for (const id of group.tabIds) {
    if (seen.has(id)) context.addIssue({ code: "custom", path: ["groups"], message: "标签页不能重复出现在分组里" });
    seen.add(id);
  }
});
export interface TabSettings { idleDays: number; autoStash: boolean; urls: "redacted" | "origin"; allowAssistant: boolean }
export interface TabSelection {
  tabIds: number[];
  /** 受保护的页必须本人亲自勾选，不能用默认勾选代替。 */
  explicitTabIds: number[];
  groupTitles?: Record<number, string>;
  stashNames?: Record<number, string>;
}
export interface TabApplyInput { plan: TabPlan; snapshotAt: number; selection: TabSelection; proposalId?: string }
export interface TabApplyProgress { phase: "group" | "stash" | "close" | "done"; done: number; total: number }
export interface TabAutoState { at: number; count: number }
export type TabTidyReason = "invalid_message" | "invalid_plan" | "stale_snapshot" | "proposal_changed" | "not_found" | "stash_full" | "stash_group_full" | "storage_failed"
  | "not_connected" | "old_version" | "timeout" | "failed" | "cancelled";
export const DEFAULT_TAB_SETTINGS: TabSettings = { idleDays: 7, autoStash: false, urls: "redacted", allowAssistant: false };
const settingsSchema = z.object({ idleDays: z.number().int().min(1).max(3650).catch(7), autoStash: z.boolean().catch(false),
  urls: z.enum(["redacted", "origin"]).catch("redacted"), allowAssistant: z.boolean().catch(false) });
/** 缺键和坏数据只在读时归一化，不把默认值写回。 */
export function normalizeTabSettings(value: unknown): TabSettings {
  const parsed = settingsSchema.safeParse(value);
  return parsed.success ? parsed.data : { ...DEFAULT_TAB_SETTINGS };
}
const httpUrl = z.string().refine(value => { try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; } });
export const storedTabSchema = z.object({ url: httpUrl, title: z.string(), favIconUrl: z.string().optional(), pinned: z.boolean(),
  group: z.object({ title: z.string(), color: tabGroupColorSchema }).optional() });
export type StoredTab = z.infer<typeof storedTabSchema>;
const stashSchema = z.object({ id: z.string().min(1), name: z.string().min(1), createdAt: z.number().int().nonnegative(),
  source: z.enum(["manual", "plan", "auto"]), tabs: z.unknown() });
export interface TabStash extends Omit<z.infer<typeof stashSchema>, "tabs"> { tabs: StoredTab[] }
export const closedTabSchema = z.object({ id: z.string().min(1), closedAt: z.number().int().nonnegative(), url: httpUrl, title: z.string(),
  favIconUrl: z.string().optional(), reason: z.string().optional() });
export type ClosedTab = z.infer<typeof closedTabSchema>;
export const proposalSchema = z.object({ id: z.string().min(1), plan: tabPlanSchema, snapshotAt: z.number().int(),
  from: z.enum(["assistant", "ask"]), taskId: z.string().optional() });
export type TabProposal = z.infer<typeof proposalSchema>;
/** Chrome 的数字键对象按数字顺序读取，其他对象不当列表。 */
export function tabStorageList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).filter(([key]) => /^\d+$/.test(key)).sort(([a], [b]) => Number(a) - Number(b)).map(([, item]) => item);
}
export function normalizeStoredTabs(value: unknown): StoredTab[] {
  return tabStorageList(value).flatMap(item => { const parsed = storedTabSchema.safeParse(item); return parsed.success ? [parsed.data] : []; });
}
export function normalizeTabStash(value: unknown): TabStash[] {
  // 已有的合法记录不按容量截掉；容量只在新增时拒绝，避免升级时丢旧组。
  return tabStorageList(value).flatMap(item => { const parsed = stashSchema.safeParse(item);
    if (!parsed.success) return []; const tabs = normalizeStoredTabs(parsed.data.tabs); return tabs.length ? [{ ...parsed.data, tabs }] : []; });
}
export function normalizeClosedTabs(value: unknown, now = Date.now()): ClosedTab[] {
  return tabStorageList(value).flatMap(item => { const parsed = closedTabSchema.safeParse(item); return parsed.success && parsed.data.closedAt >= now - CLOSED_TTL ? [parsed.data] : []; })
    .sort((a, b) => a.closedAt - b.closedAt).slice(-CLOSED_LIMIT);
}
export function normalizeTabProposal(value: unknown): TabProposal | null { const p = proposalSchema.safeParse(value); return p.success ? p.data : null; }
export type TabRule = "duplicates" | "idle" | "site";
export interface TabRuleSnapshot extends TabSnapshot { groupedIds?: number[] }
const emptyPlan = (): TabPlan => ({ groups: [], close: [], stash: [] });
/** 重复关系由遮盖前的地址建立；规则不根据遮盖后的地址重新猜重复。 */
export function duplicateTabPlan(snapshot: TabSnapshot, _settings: TabSettings): TabPlan {
  return { ...emptyPlan(), close: snapshot.tabs.filter(t => t.duplicateOf !== undefined).map(t => ({ tabId: t.tabId, reason: "和另一个标签页重复" })) };
}
export function tabStashName(at: number): string {
  const date = new Date(at); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} 收起的`;
}
/** 未知最后访问时间不算很久没看；受保护的默认不收起。 */
export function tabIsIdle(tab: Pick<TabInfo, "pinned" | "active" | "audible" | "idleMinutes">, settings: TabSettings): boolean {
  return !tabNeedsExplicitChoice(tab) && tab.idleMinutes !== undefined && tab.idleMinutes > settings.idleDays * 1440;
}
export function idleTabPlan(snapshot: TabSnapshot, settings: TabSettings): TabPlan {
  const tabIds = snapshot.tabs.filter(t => tabIsIdle(t, settings)).map(t => t.tabId);
  return { ...emptyPlan(), stash: tabIds.length ? [{ name: tabStashName(snapshot.takenAt), tabIds }] : [] };
}
export function siteTabPlan(snapshot: TabRuleSnapshot, _settings: TabSettings): TabPlan {
  const sites = new Map<string, number[]>();
  const grouped = new Set(snapshot.groupedIds);
  for (const t of snapshot.tabs) if (!t.group && !grouped.has(t.tabId)) { const host = t.host.replace(/^www\./i, ""); const ids = sites.get(host) ?? []; ids.push(t.tabId); sites.set(host, ids); }
  // 主名用去掉 www 的主机；不猜公共后缀（co.uk 等）的注册域。
  return { ...emptyPlan(), groups: [...sites].filter(([, ids]) => ids.length > 1).slice(0, 40).map(([host, tabIds]) => ({ title: host.slice(0, 60), tabIds })) };
}
export const tabRules = { duplicates: duplicateTabPlan, idle: idleTabPlan, site: siteTabPlan };
