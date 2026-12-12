import type { BridgePresence, BridgeRecord, BridgeState, BridgeTaskState } from "./bridge-messages.ts";
import type { ActuatorStep, BridgePending } from "./bridge-protocol.ts";
import { hostMatches } from "../host-patterns.ts";

// 侧边栏「操作」页、壳的横幅、popup 的胶囊、管理页的站点和页面顶部的胶囊共用的纯函数：
// 把后台的 BridgeState（shared/bridge/bridge-messages.ts）翻成界面上的话。只读不改，后台的类型以代码为准。
//
// 后台还没给、界面先按“有就显示”写的字段（字段名写进了 chrome/docs/changes/bridge/design.md「给界面的约定」，后台接上以后自动生效）：
// - 任务：kind 为 "replay" 时的 skill、startStep、totalSteps（回放只带后半段步骤，步号从 startStep 起，总数是 totalSteps）；
//   停下时的 candidates（对上多个元素时的候选）。
// - 记录：reason（presence / rule / approval / default / skill）、rule、skill（依据），方法和路径现在从 description 里拆。
// - 待批准：body（已遮盖的请求内容摘要）、reason（“没见过的写接口”这类原因）、remember（卡片有没有“以后不再审批”）。

/** 任务上界面要用、后台可能还没给的字段（见文件开头）。 */
export type BridgeTaskView = BridgeTaskState & {
  skill?: string;
  startStep?: number;
  totalSteps?: number;
  candidates?: { role?: string; name?: string; text?: string; css?: string; locator?: { role?: string; name?: string; text?: string; css?: string }; description?: string }[];
};
export type BridgeRecordView = BridgeRecord & { reason?: string; rule?: string | null; skill?: string };
export type BridgePendingView = BridgePending & { body?: string; reason?: string; remember?: boolean };

export interface PresenceReason {
  key: "idle" | "foreground" | "sidepanel";
  ok: boolean;
  label: string;
}

/** 在场的三条依据，满足的写“刚才有键鼠操作”，不满足的写清楚是哪一条。 */
export function presenceReasons(presence: BridgePresence): PresenceReason[] {
  return [
    { key: "idle", ok: presence.idleActive, label: presence.idleActive ? "刚才有键鼠操作" : "一分钟没有键鼠操作" },
    { key: "foreground", ok: presence.foreground, label: presence.foreground ? "被操作的是前台标签页" : "被操作的不是前台标签页" },
    { key: "sidepanel", ok: presence.sidepanelOpen, label: presence.sidepanelOpen ? "侧边栏开着" : "侧边栏没开" }
  ];
}

/**
 * 「操作」页最上面要说的是哪种情况：
 * - off：名单为空，功能关着（后台不登记、不 poll）；
 * - no-omem：没有能用的 omem 连接（没连接、没登录、令牌不是 om_）；
 * - reconnecting：连接在，通道断了在退避重连（后台给了 error）；
 * - connecting：刚配好，hello 还没回来；
 * - busy：有任务或等批准的；idle：连着、空闲。
 */
export type BridgeMode = "off" | "no-omem" | "connecting" | "reconnecting" | "busy" | "idle";
export function bridgeMode(state: BridgeState | null, omemReady: boolean): BridgeMode {
  if (!state || !state.enabled) return "off";
  if (state.tasks.length || state.pending.length) return "busy";
  if (state.connected) return "idle";
  // 通道没连上时才看侧边栏自己的 omem 连接：没有能用的连接就别说“在重连”
  if (!omemReady) return "no-omem";
  return state.error ? "reconnecting" : "connecting";
}

/** 要本人动手的数：等批准的写请求 + 停在登录框的任务 + 等允许名单外站点的任务。导航角标、横幅、popup 都用它。 */
export function attentionCount(state: BridgeState | null): number {
  if (!state) return 0;
  return state.pending.length + state.tasks.filter((task) => task.phase === "login" || task.phase === "site").length;
}

/** 横幅上那一句：先说要批准的，再说要登录的。没有就是 null。 */
export function attentionText(state: BridgeState | null): string | null {
  if (!state) return null;
  const pending = state.pending.length;
  const login = state.tasks.filter((task) => task.phase === "login").length;
  const site = state.tasks.find((task) => task.phase === "site")?.site?.host;
  const parts = [
    pending ? `批准 ${pending} 个写请求` : "",
    site ? `允许打开 ${site}` : "",
  ].filter(Boolean);
  if (parts.length) return `助手等你${parts.join("，还要")}${login ? "，还停在一个登录框" : ""}`;
  if (login) return "助手停在登录框，等你处理";
  return null;
}

/** 助手是不是正在动（不算暂停、不算等你）：导航上的状态点、popup 的“助手在操作”。 */
export function operating(state: BridgeState | null): boolean {
  return !!state?.tasks.some((task) => task.phase === "running" || task.phase === "queued" || task.phase === "pending" || task.phase === "paused" || task.phase === "login" || task.phase === "site");
}

/** 任务是怎么来的：照某个技能回放，还是助手临场操作。read / fetch / tabs 各有一句。 */
export function taskSource(task: BridgeTaskView): string {
  if ((task.kind as string) === "replay") return task.skill ? `照技能「${task.skill}」回放` : "照技能回放";
  if (task.kind === "act") return "助手临场操作";
  if (task.kind === "read") return "助手在读页面";
  if (task.kind === "fetch") return "助手在页面里发一个请求";
  if ((task.kind as string) === "login-state") return "助手在管这个页面的登录态";
  return "助手在看开着的标签页";
}

/** 任务卡的标题：有步骤时是正在做的那一步，否则是来源那一句。 */
export function taskTitle(task: BridgeTaskView): string {
  // 宿主给了标题就照它显示（登录态这类没有步骤的任务靠这一句）。
  if (task.title) return task.title;
  const step = task.steps[task.index];
  if (task.steps.length && step) return step.description || stepFallback(step);
  return taskSource(task);
}

/** 步骤没写说明时的一句（宿主的 description 可选）。 */
export function stepFallback(step: ActuatorStep): string {
  const target = step.locator?.name || step.locator?.text || step.locator?.css || step.value || "";
  const verb = ({ navigate: "打开", open_tab: "开新标签页", close_tab: "关掉标签页", click: "点", fill: "填", press_key: "按键", select_option: "选", wait_for: "等", extract: "读出" } as Record<string, string>)[step.action] ?? step.action;
  return target ? `${verb}「${target.slice(0, 60)}」` : verb;
}

export type StepState = "done" | "current" | "waiting" | "failed" | "todo";
export interface StepRow {
  id: string;
  /** 在完整技能里是第几步（从 1 起）；回放从 startStep 起数 */
  number: number;
  text: string;
  state: StepState;
  /** 停在这一步的原因（等你批准、等你登录、失败的话） */
  note?: string;
}

/** 回放的步号从 startStep 起算，总数是 totalSteps；临场操作就是本次的步骤数。 */
export function stepNumbers(task: BridgeTaskView): { first: number; total: number } {
  const first = Number.isInteger(task.startStep) && task.startStep! > 0 ? task.startStep! : 1;
  const total = Number.isInteger(task.totalSteps) && task.totalSteps! >= first - 1 + task.steps.length ? task.totalSteps! : first - 1 + task.steps.length;
  return { first, total };
}

/**
 * 步骤列表：做完的（results 里 ok）、正在做的（index）、等你的（pending / login，暖色）、失败的、还没做的。
 * 后台的 results 只有做完的连续前缀；index 是正在做的那一步。
 */
export function stepRows(task: BridgeTaskView): StepRow[] {
  const { first } = stepNumbers(task);
  const done = new Set(task.results.filter((result) => result.ok).map((result) => result.id));
  return task.steps.map((step, i) => {
    const text = step.description || stepFallback(step);
    const row: StepRow = { id: step.id, number: first + i, text, state: "todo" };
    // 等批准、等登录、失败停在 index 这一步：这一步的动作可能已经做完（点击引起的写请求在等批准），仍算“在等”这一步
    const held = i === task.index && (task.phase === "pending" || task.phase === "login" || task.phase === "site" || task.phase === "failed");
    if (!held && (done.has(step.id) || (task.phase === "done" && i <= task.index))) row.state = "done";
    else if (i === task.index) {
      if (task.phase === "failed") row.state = "failed";
      else if (task.phase === "pending" || task.phase === "login" || task.phase === "site") row.state = "waiting";
      else row.state = "current";
      if (task.phase === "pending") row.note = "等你批准";
      else if (task.phase === "login") row.note = "等你登录";
      else if (task.phase === "site") row.note = `等你允许 ${task.site?.host ?? "名单外的站点"}`;
      else if (task.phase === "paused") row.note = "已暂停";
      else if (task.phase === "failed") row.note = task.message || "停在这一步";
    }
    return row;
  });
}

/** 进度条的每一段：和步骤一一对应，颜色跟着步骤状态。 */
export function progressSegments(task: BridgeTaskView): StepState[] {
  return stepRows(task).map((row) => row.state);
}

/** “第 3 / 5 步”：回放按完整技能计数。没有步骤的任务（读页面、请求）返回 null。 */
export function stepCounter(task: BridgeTaskView): { current: number; total: number } | null {
  if (!task.steps.length) return null;
  const { first, total } = stepNumbers(task);
  return { current: Math.min(first + task.index, total), total };
}

/** 任务现在的状态，一个短词：在做、暂停、等你批准、等你登录、排队。 */
export function phaseLabel(task: BridgeTaskState): string {
  return ({ queued: "排队中", running: "在做", paused: "已暂停", login: "等你登录", pending: "等你批准", site: "等你允许站点", done: "做完了", failed: "停下了" } as Record<string, string>)[task.phase] ?? task.phase;
}

/** 等批准的这一条属于哪个任务（同一次运行）：任务卡上标“等你批准”、跳到标签页用。 */
export function taskForPending(state: BridgeState, pending: BridgePending): BridgeTaskState | undefined {
  return state.tasks.find((task) => task.runId === pending.runId && task.phase === "pending") ?? state.tasks.find((task) => task.runId === pending.runId);
}

/** 等批准那一条的原因：规则名（“规则「批量类接口在场也要问」”），没有规则时是后台给的 reason 或“没见过的写接口”。 */
export function pendingReason(pending: BridgePendingView): string {
  if (pending.rule) return `规则「${pending.rule}」`;
  if (pending.reason) return pending.reason;
  return "没见过的写接口";
}

export interface RecordRow {
  at: number;
  /** 放行、拒绝、等批准、做完、停下 */
  verdict: string;
  tone: "ok" | "danger" | "warn" | "muted";
  method?: string;
  path: string;
  host?: string;
  /** 依据：你在场、规则〈名字〉、技能〈名字〉、你批准的、默认 */
  basis?: string;
}

const KIND_LABELS: Record<string, string> = { act: "临场操作", replay: "回放", read: "读页面", fetch: "页面里的请求", tabs: "列标签页" };

/** 一条记录：判定拆成方法、主机、路径；任务写“临场操作 · 完成”。 */
export function recordRow(record: BridgeRecordView): RecordRow {
  if (record.kind === "judgment") {
    const [method = "", target = ""] = record.description.split(" ", 2);
    const slash = target.indexOf("/");
    const host = slash > 0 ? target.slice(0, slash) : target;
    const path = slash >= 0 ? target.slice(slash) : "/";
    const verdict = record.outcome === "allow" ? "放行" : record.outcome === "deny" ? "拒绝" : record.outcome === "pending" ? "等批准" : record.outcome;
    const tone = record.outcome === "allow" ? "ok" : record.outcome === "deny" ? "danger" : "warn";
    return { at: record.at, verdict, tone, method, host, path, basis: recordBasis(record) };
  }
  const ok = record.outcome === "完成";
  return { at: record.at, verdict: ok ? "做完" : "停下", tone: ok ? "muted" : "danger", path: KIND_LABELS[record.description] ?? record.description, ...(ok ? {} : { basis: record.outcome }) };
}

/** 依据（后台记录里有 reason 时）：presence 你在场、rule 规则〈名字〉、approval 你批准的、skill 技能〈名字〉、default 默认。 */
export function recordBasis(record: BridgeRecordView): string | undefined {
  if (record.skill) return `技能「${record.skill}」`;
  switch (record.reason) {
    case "presence":
      return "你在场";
    case "rule":
      return record.rule ? `规则「${record.rule}」` : "规则";
    case "approval":
      return "你批准的";
    case "default":
      return "默认";
    default:
      return undefined;
  }
}

/** 时间：今天的写 10:44，别的天写 11-28 10:44。 */
export function recordTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return new Date(now).toDateString() === d.toDateString() ? time : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

/**
 * 管理页每个站点“最近用过几次”：数最近记录（后台最多留 50 条）里落在这个站点上的写请求判定。
 * 任务记录不带主机，读页面不留记录，所以这个数只算写请求，界面上写“最近 N 次写请求”。
 */
export function siteUsage(sites: readonly string[], recent: readonly BridgeRecord[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(sites.map((site) => [site, 0]));
  for (const record of recent) {
    if (record.kind !== "judgment") continue;
    const host = recordRow(record).host;
    if (!host) continue;
    let url: URL;
    try {
      url = new URL(`https://${host}/`);
    } catch {
      continue;
    }
    for (const site of sites) if (hostMatches(site, url)) counts[site]++;
  }
  return counts;
}
