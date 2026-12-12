import {
  duplicateTabPlan,
  idleTabPlan,
  siteTabPlan,
  tabNeedsExplicitChoice,
  type TabApplyResult,
  type TabGroupColor,
  type TabInfo,
  type TabPlan,
  type TabRule,
  type TabSelection,
  type TabSettings,
  type TabSnapshot,
  type TabStash
} from "../../shared/tabs/tab-tidy";

// 侧边栏「标签页」页的纯函数（后台和消息在 background/tabs/tab-tidy-service.ts、shared/tabs/tab-tidy-messages.ts）：
// 方案怎么摆成分组、收起、关掉三块，默认勾哪些，勾选和改名怎么变成 apply 的 selection，跳过的原因和失败原因怎么说。
// 只读快照和方案，不碰 chrome.*，配 tabs-view.test.ts。

/** 方案从哪来：本地规则、本人在侧边栏让助手整理、助手在对话里提的 */
export type PlanSource = { kind: "rule"; rule: TabRule } | { kind: "ask"; proposalId: string } | { kind: "assistant"; proposalId: string };

export interface PlanRow {
  tabId: number;
  title: string;
  host: string;
  /** “3 天没看”；浏览器没给最后访问时间时为空 */
  idle: string;
  /** 方案里写的理由（关掉的逐条有，收起的整组一条） */
  reason: string;
  /** 默认不替本人勾的原因：“固定的”“正在出声”“正在看的”；没有为空 */
  guard: string;
  /** 快照里找不到这一页（清单过期）：只显示编号 */
  missing: boolean;
}

export interface PlanBlockGroup { index: number; title: string; color?: TabGroupColor; rows: PlanRow[] }
export interface PlanBlockStash { index: number; name: string; reason: string; rows: PlanRow[] }
export interface PlanView { groups: PlanBlockGroup[]; stash: PlanBlockStash[]; close: PlanRow[]; note: string }

/** 三条本地规则在快捷按钮上的名字（“很久没看的”按设置里的天数写） */
export function ruleLabel(rule: TabRule, settings: Pick<TabSettings, "idleDays">): string {
  if (rule === "duplicates") return "重复的";
  if (rule === "idle") return `${settings.idleDays} 天没看的`;
  return "按站点分组";
}

/** 快捷按钮上的数：重复的几页、很久没看的几页、能分成几组。站点分组少了后台私有的“已分组 id”，按快照里已有的分组跳过，数可能略多。 */
export function quickCounts(snapshot: TabSnapshot, settings: TabSettings): Record<TabRule, number> {
  return {
    duplicates: duplicateTabPlan(snapshot, settings).close.length,
    idle: idleTabPlan(snapshot, settings).stash.reduce((sum, set) => sum + set.tabIds.length, 0),
    site: siteTabPlan(snapshot, settings).groups.length
  };
}

/** 默认不勾的原因（tabNeedsExplicitChoice 的三种），给本人看的短语 */
export function guardText(tab: Pick<TabInfo, "pinned" | "active" | "audible">): string {
  if (!tabNeedsExplicitChoice(tab)) return "";
  const parts: string[] = [];
  if (tab.pinned) parts.push("固定的");
  if (tab.audible) parts.push("正在出声");
  if (tab.active) parts.push("正在看的");
  return parts.join("、");
}

/** 多久没看：分钟数来自浏览器的最后访问时间；没给的不写，免得写成“刚看过” */
export function idleText(minutes: number | undefined): string {
  if (minutes === undefined) return "";
  if (minutes < 1) return "刚看过";
  if (minutes < 60) return `${minutes} 分钟没看`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)} 小时没看`;
  return `${Math.floor(minutes / (60 * 24))} 天没看`;
}

function row(byId: Map<number, TabInfo>, tabId: number, reason = ""): PlanRow {
  const tab = byId.get(tabId);
  if (!tab) return { tabId, title: `标签页 #${tabId}`, host: "", idle: "", reason, guard: "", missing: true };
  return { tabId, title: tab.title || tab.host || tab.url, host: tab.host.replace(/^www\./i, ""), idle: idleText(tab.idleMinutes), reason, guard: guardText(tab), missing: false };
}

/** 把方案摆成三块：分组、收起、关掉，每一行带标题、站点、多久没看、理由和默认不勾的原因 */
export function planView(plan: TabPlan, snapshot: TabSnapshot | null): PlanView {
  const byId = new Map((snapshot?.tabs ?? []).map((tab) => [tab.tabId, tab]));
  return {
    groups: plan.groups.map((group, index) => ({ index, title: group.title, color: group.color, rows: group.tabIds.map((id) => row(byId, id)) })),
    stash: plan.stash.map((set, index) => ({ index, name: set.name, reason: set.reason ?? "", rows: set.tabIds.map((id) => row(byId, id)) })),
    close: plan.close.map((item) => row(byId, item.tabId, item.reason)),
    note: plan.note ?? ""
  };
}

/** 方案里出现的全部标签页（去重，分组里的也算） */
export function planTabIds(plan: TabPlan): number[] {
  return [...new Set([...plan.groups.flatMap((group) => group.tabIds), ...plan.close.map((item) => item.tabId), ...plan.stash.flatMap((set) => set.tabIds)])];
}

/** 要本人亲自勾的：固定、出声、当前（快照里找不到的不算，后台会按 gone 跳过） */
export function guardedIds(plan: TabPlan, snapshot: TabSnapshot | null): Set<number> {
  const byId = new Map((snapshot?.tabs ?? []).map((tab) => [tab.tabId, tab]));
  return new Set(planTabIds(plan).filter((id) => {
    const tab = byId.get(id);
    return !!tab && tabNeedsExplicitChoice(tab);
  }));
}

/** 默认勾选：方案里的都勾上，要本人亲自勾的除外 */
export function defaultChecked(plan: TabPlan, snapshot: TabSnapshot | null): Set<number> {
  const guarded = guardedIds(plan, snapshot);
  return new Set(planTabIds(plan).filter((id) => !guarded.has(id)));
}

/** 摘要行的三个数：勾中的标签页里，进分组的、关掉的、收起的各几个（和应用结果的计数是同一个口径） */
export function planSummary(plan: TabPlan, checked: ReadonlySet<number>): { grouped: number; closed: number; stashed: number } {
  return {
    grouped: plan.groups.reduce((sum, group) => sum + group.tabIds.filter((id) => checked.has(id)).length, 0),
    closed: plan.close.filter((item) => checked.has(item.tabId)).length,
    stashed: plan.stash.reduce((sum, set) => sum + set.tabIds.filter((id) => checked.has(id)).length, 0)
  };
}

/** 勾中的标签页里有没有要进分组的（决定点应用时要不要先问「标签页分组」权限） */
export function planNeedsGroups(plan: TabPlan, checked: ReadonlySet<number>): boolean {
  return plan.groups.some((group) => group.tabIds.some((id) => checked.has(id)));
}

/**
 * 勾选和改名变成 apply 的 selection：
 * - tabIds 是勾中的；explicitTabIds 只放本人亲自勾的保护项（固定、出声、当前），后台据此放行，默认勾选代替不了。
 * - 组名、收起名只带改过的；清空或超过 60 字的不带（后台按原名），键是序号字符串（消息校验只认数字键）。
 */
export function buildSelection(
  plan: TabPlan,
  checked: ReadonlySet<number>,
  guarded: ReadonlySet<number>,
  titles: Record<number, string>,
  names: Record<number, string>
): TabSelection {
  const ids = planTabIds(plan).filter((id) => checked.has(id));
  const edited = (value: string | undefined, original: string) => {
    const text = (value ?? "").trim();
    return text && text !== original && text.length <= 60 ? text : null;
  };
  const groupTitles: Record<string, string> = {};
  plan.groups.forEach((group, index) => {
    const text = edited(titles[index], group.title);
    if (text) groupTitles[String(index)] = text;
  });
  const stashNames: Record<string, string> = {};
  plan.stash.forEach((set, index) => {
    const text = edited(names[index], set.name);
    if (text) stashNames[String(index)] = text;
  });
  return {
    tabIds: ids,
    explicitTabIds: ids.filter((id) => guarded.has(id)),
    ...(Object.keys(groupTitles).length ? { groupTitles } : {}),
    ...(Object.keys(stashNames).length ? { stashNames } : {})
  } as TabSelection;
}

/** 方案的来源，写在方案顶上 */
export function sourceText(source: PlanSource, settings: Pick<TabSettings, "idleDays">): string {
  if (source.kind === "rule") return `本地规则 · ${ruleLabel(source.rule, settings)}`;
  if (source.kind === "ask") return "你让助手整理的";
  return "助手在对话里提的，等你处理";
}

/** 应用后跳过的原因（TabApplyResult.skipped.why） */
export const SKIPPED_TEXT: Record<TabApplyResult["skipped"][number]["why"], string> = {
  gone: "已经关掉了",
  navigated: "方案出来以后换了地址",
  unchecked: "你没勾",
  protected: "现在是固定的、出声的或正在看的，没亲自勾就不动",
  failed: "Chrome 没做成"
};

/** 应用后的提醒（TabApplyResult.warnings） */
export const WARNING_TEXT: Record<NonNullable<TabApplyResult["warnings"]>[number], string> = {
  tab_groups_permission_required: "没有「标签页分组」权限：分组建好了，但没有名字和颜色。",
  stash_full: "收起来的已经满 200 组，这次没收起：先删掉一些旧的。",
  stash_group_full: "一组最多收起 300 个，多出来的没收起。",
  storage_failed: "存收起记录时出错，那一组没关掉。"
};

/** 后台回的失败原因换成大白话（发问和别的命令共用；没认出的原因用后台给的那句话） */
export function failureText(reason: string | undefined, error: string | undefined): string {
  switch (reason) {
    case "not_connected":
      return "还没连上 omem：先在管理页连上，再让助手整理。三个本地按钮不用连 omem。";
    case "old_version":
      return "连着的 omem 版本旧，还不会整理标签页：升级 omem 以后再试。";
    case "timeout":
      return "助手两分钟内没给出方案：稍后再试，或者换一句话。";
    case "invalid_plan":
      return "助手给的方案和现在开着的标签页对不上，没采用：再试一次。";
    case "cancelled":
      return "已取消。";
    case "stale_snapshot":
      return "这份方案用的清单已经过期：重新生成一次方案。";
    case "proposal_changed":
      return "方案已经换成新的了：先看新方案。";
    case "stash_full":
      return "收起来的已经满 200 组：先删掉一些旧的。";
    case "stash_group_full":
      return "一组最多收起 300 个。";
    case "storage_failed":
      return "写扩展的存储时出错，没做成。";
    case "not_found":
      return "这一项已经不在了。";
    case "failed":
      return error ? `没做成：${error}` : "没做成，稍后再试。";
    default:
      return error || "没做成，稍后再试。";
  }
}

/** 收起来的一组从哪来 */
export const STASH_SOURCE_TEXT: Record<TabStash["source"], string> = { manual: "手动", plan: "方案", auto: "自动" };

/** 日期：今天写时刻，今年写月日，更早写年月日 */
export function dateText(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  if (date.toDateString() === today.toDateString()) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getFullYear() === today.getFullYear()) return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 收起和关掉的记录里存的是完整地址：列表上只写主机，完整地址放在悬停里 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

/** 管理页“多久算没看（天）”的输入：整数 1–3650，别的（空、小数、负数、太大）返回 null，不保存 */
export function parseIdleDays(text: string): number | null {
  const value = text.trim();
  if (!/^\d{1,4}$/.test(value)) return null;
  const days = Number(value);
  return days >= 1 && days <= 3650 ? days : null;
}

/** Chrome 标签页分组的九种颜色在列表里的小圆点（照 Chrome 浅色主题的色值；这是浏览器自己的颜色，不走 token） */
export const GROUP_COLOR: Record<TabGroupColor, string> = {
  grey: "#5f6368",
  blue: "#1a73e8",
  red: "#d93025",
  yellow: "#f9ab00",
  green: "#188038",
  pink: "#d01884",
  purple: "#a142f4",
  cyan: "#007b83",
  orange: "#fa903e"
};
