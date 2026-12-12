import { normalizeStoredList } from "../stored-list.ts";
import type { BridgeIdentity, BridgeJournalEntry, BridgePresence, BridgeRecord } from "./bridge-messages.ts";
import { matchesAnyHost } from "../host-patterns.ts";
import type { BridgeWatch } from "./bridge-protocol.ts";

/** 在场必须是同一个窗口的侧边栏、前台页和真实键鼠活动同时成立。 */
export function bridgePresence(input: { idle: string; focused: boolean; active: boolean; sidepanelOpen: boolean }): BridgePresence {
  const idleActive = input.idle === "active";
  const foreground = input.focused && input.active;
  return { idleActive, foreground, sidepanelOpen: input.sidepanelOpen, present: idleActive && foreground && input.sidepanelOpen };
}
export const absentPresence = (): BridgePresence => bridgePresence({ idle: "idle", focused: false, active: false, sidepanelOpen: false });
export function bridgeIdentity(raw: unknown): BridgeIdentity | null {
  const v = raw as Partial<BridgeIdentity> | null;
  return typeof v?.id === "string" && v.id.length > 0 && v.id.length <= 128 && typeof v.name === "string" && v.name.trim()
    ? { id: v.id, name: v.name.trim().slice(0, 160) } : null;
}
export function defaultBrowserName(os: string): string {
  return `${({ mac: "macOS", win: "Windows", linux: "Linux", cros: "ChromeOS", android: "Android" } as Record<string, string>)[os] ?? "这台设备"} 上的 Chrome`;
}
export function bridgeJournal(raw: unknown): BridgeJournalEntry[] {
  return normalizeStoredList(raw).filter((v): v is BridgeJournalEntry => {
    const x = v as BridgeJournalEntry | null;
    return !!x && typeof x.taskId === "string" && !!x.taskId && typeof x.owner === "string" && !!x.owner && Number.isFinite(x.expiresAt) &&
      !!x.state && Array.isArray(x.state.steps) && Array.isArray(x.state.results) && ["running", "outbox", "sent"].includes(x.delivery);
  }).slice(-100);
}
export function bridgeRecords(raw: unknown): BridgeRecord[] {
  return normalizeStoredList(raw).filter((v): v is BridgeRecord => {
    const x = v as BridgeRecord | null;
    return !!x && Number.isFinite(x.at) && ["task", "judgment"].includes(x.kind) && typeof x.description === "string" && typeof x.outcome === "string";
  }).slice(-50);
}
/** 本地端口约束仍逐请求检查；宿主 hello 当前只收主机，不能将端口原样发送。 */
export function registrationSites(sites: readonly string[]): string[] {
  return [...new Set(sites.map(s => s.replace(/:\d+$/, "")).filter(s => /^(?:\*\.)?[\w.-]+$/.test(s)))].slice(0, 256);
}
/** 所有写方法都问，watch 只补充规则覆盖；GET / HEAD 始终按读处理。 */
export function needsBridgeJudge(method: string, url: string, watch: BridgeWatch): boolean {
  if (["GET", "HEAD"].includes(method)) return false;
  return ["POST", "PUT", "PATCH", "DELETE", ...watch.siteWriteMethods].includes(method) ||
    watch.watch.some(rule => matchesAnyHost([rule.host], url) && (!rule.methods || rule.methods.includes(method)));
}

/** 结束状态保留 30 秒供任务卡展示，历史账本仍按原数量保留用于幂等。 */
export function visibleBridgeTasks(entries: BridgeJournalEntry[], owner: string | undefined, now = Date.now()) {
  return entries.filter(e => e.owner === owner && (e.delivery === "running" || (e.state.finishedAt !== undefined && now - e.state.finishedAt < 30_000))).map(e => e.state);
}
