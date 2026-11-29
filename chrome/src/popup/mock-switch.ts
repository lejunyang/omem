import type { MockGroup, MockRule } from "../shared/mock-rules";

// popup 的 Mock 总开关。现在的 Mock 是“组 + 规则”，没有一个全局开关：引擎（后台和页面钩子）只认组和规则各自的 enabled。
// 所以总开关的做法是：关 = 把开着的组都关掉，并记下关之前开着哪几组；开 = 把记下的那几组重新打开。
// 这样不改引擎、不动规则本身；Mock 的新模型（集、场景）合进来以后，总开关改成新模型自己的开关，这个文件随之删掉。

/** 关掉总开关时记下“之前开着的组”（chrome.storage.local），重新打开时照这个恢复。 */
export const MOCK_PAUSED_GROUPS_KEY = "omem.popup.mockPausedGroups";

export interface MockSwitchState {
  /** 至少有一组开着 */
  on: boolean;
  /** 开着的组里开着的规则数：真正会生效的那些 */
  activeRules: number;
  /** 全部规则数 */
  totalRules: number;
}

export function mockSwitchState(rules: readonly MockRule[], groups: readonly MockGroup[]): MockSwitchState {
  const enabledGroups = new Set(groups.filter((group) => group.enabled).map((group) => group.id));
  return {
    on: enabledGroups.size > 0,
    activeRules: rules.filter((rule) => rule.enabled && enabledGroups.has(rule.groupId)).length,
    totalRules: rules.length
  };
}

/** 关掉：所有组 enabled=false，返回新的组和关之前开着的组 id。 */
export function pauseMockGroups(groups: readonly MockGroup[], now: number): { groups: MockGroup[]; paused: string[] } {
  const paused = groups.filter((group) => group.enabled).map((group) => group.id);
  return {
    groups: groups.map((group) => (group.enabled ? { ...group, enabled: false, updatedAt: now } : group)),
    paused
  };
}

/**
 * 打开：恢复记下的那几组。没有记录（或记的组都已经删了）时打开全部组：
 * 本人点“开”就是要 Mock 生效，不能点了没反应。
 */
export function resumeMockGroups(groups: readonly MockGroup[], paused: unknown, now: number): MockGroup[] {
  const ids = new Set(normalizePausedGroups(paused).filter((id) => groups.some((group) => group.id === id)));
  const restore = ids.size ? ids : new Set(groups.map((group) => group.id));
  return groups.map((group) => (restore.has(group.id) && !group.enabled ? { ...group, enabled: true, updatedAt: now } : group));
}

/** 记录可能是旧版本或被改坏的：只认字符串数组，数字键对象（{"0": id}）也认。 */
export function normalizePausedGroups(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value && typeof value === "object" ? Object.values(value as Record<string, unknown>) : [];
  return list.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/** 开关下面那一句现状。 */
export function mockSwitchSummary(state: MockSwitchState): string {
  if (!state.totalRules) return "还没有规则";
  if (!state.on) return `已暂停 · 共 ${state.totalRules} 条规则`;
  return state.activeRules ? `${state.activeRules} 条规则生效` : "开着的组里没有开着的规则";
}
