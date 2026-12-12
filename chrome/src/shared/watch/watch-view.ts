import type { DiffLine } from "../ui/code";
import type { WatchResult, WatchTask } from "./watch-task";
import type { WatchWeak } from "./watch-messages";

// 「观察」界面用的纯函数：侧边栏的「观察」页、「这一页」的单子、popup 和页面上的标记共用。
// 只管怎么说、怎么分组、怎么比对给人看；任务本身的规则（间隔、上限、状态怎么变）在 watch-task.ts 和后台。

/** 一条任务现在给人看的状态。暂停和“规则已停”是任务上单独的标记，优先于检查状态显示。 */
export type WatchShownState = "ok" | "missing" | "invalid" | "no_permission" | "offline" | "rule_stopped" | "paused";

export function watchShownState(task: Pick<WatchTask, "state" | "paused" | "ruleStopped">): WatchShownState {
  if (task.state === "invalid" || task.state === "no_permission") return task.state;
  if (task.paused) return "paused";
  if (task.ruleStopped) return "rule_stopped";
  return task.state;
}

export const WATCH_STATE_LABELS: Record<WatchShownState, string> = {
  ok: "正常",
  missing: "找不到",
  invalid: "失效",
  no_permission: "没权限",
  offline: "没连 omem",
  rule_stopped: "规则已停",
  paused: "已暂停"
};

/** 状态点的颜色（UiDot 的 tone） */
export function watchStateTone(state: WatchShownState): "accent" | "warn" | "danger" | "default" {
  if (state === "ok") return "accent";
  if (state === "invalid") return "danger";
  if (state === "missing" || state === "no_permission" || state === "offline" || state === "rule_stopped") return "warn";
  return "default";
}

/** 要本人动手才能恢复的：失效（重新选一块）、没权限（授权站点）。导航角标数的就是这些。 */
export function watchNeedsAction(task: Pick<WatchTask, "state">): boolean {
  return task.state === "invalid" || task.state === "no_permission";
}

/** 多久看一次：每 5 分钟、每 1 小时、每 1 小时 30 分钟、每天 */
export function watchIntervalLabel(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return minutes === 1440 ? "每天" : `每 ${minutes / 1440} 天`;
  if (minutes < 60) return `每 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `每 ${hours} 小时 ${rest} 分钟` : `每 ${hours} 小时`;
}

/** 表单里几个常用间隔；其余的是“自定” */
export const WATCH_INTERVAL_PRESETS = [5, 20, 60] as const;

/** 刚刚、3 分钟前、2 小时前、昨天 10:32、11 月 3 日 */
export function watchAgo(at: number | undefined, now: number): string {
  if (at === undefined) return "";
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const date = new Date(at);
  const today = new Date(now);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (date.toDateString() === today.toDateString()) return diff < 6 * 3_600_000 ? `${Math.floor(diff / 3_600_000)} 小时前` : `今天 ${time}`;
  const yesterday = new Date(now - 86_400_000);
  if (date.toDateString() === yesterday.toDateString()) return `昨天 ${time}`;
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 变化的时间：今天的只写 10:32，别的天带日期 */
export function watchClock(at: number, now: number): string {
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${time}`;
}

/**
 * 下次什么时候看：暂停、失效的不看；暂停以外按上次尝试（没有就上次检查）加间隔。到点了写“马上”，
 * 闹钟每分钟一次、每次最多三项，所以“马上”可能要等一两分钟。
 */
export function watchNextLabel(task: Pick<WatchTask, "paused" | "state" | "intervalMinutes" | "lastCheckedAt"> & { lastAttemptAt?: number }, now: number): string {
  if (task.paused || task.state === "invalid") return "";
  const last = task.lastAttemptAt ?? task.lastCheckedAt;
  if (last === undefined) return "下次马上看";
  const due = last + task.intervalMinutes * 60_000;
  if (due <= now) return "下次马上看";
  const minutes = Math.ceil((due - now) / 60_000);
  return minutes < 60 ? `${minutes} 分钟后再看` : `${Math.round(minutes / 60)} 小时后再看`;
}

/** 地址给人看：去掉协议和末尾斜杠 */
export function watchShortUrl(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

// ---------- 变了以后怎样（omem 的处理结果） ----------

/** 卡片上“10:32 变了 · …”后面那一句：命中没有、通知了没有、交给助手没有；tone 给颜色 */
export interface WatchVerdict {
  text: string;
  tone: "ok" | "muted" | "warn" | "danger";
  /** omem 给的一句理由（展开对比时整句显示）；没有时空串 */
  reason: string;
  /** 结果还没出来（还在判断、还没交给 omem） */
  pending: boolean;
}

/** 一条结果怎么说（设计稿 side-watch：“命中，已通知你”） */
export function watchVerdictOf(result: WatchResult): WatchVerdict {
  const reason = result.reason;
  if (result.status === "no_rule") return { text: "没有规则处理（规则已停）", tone: "warn", reason: "", pending: false };
  if (result.status === "error") return { text: reason ? `处理出错：${reason}` : "处理出错", tone: "danger", reason, pending: false };
  if (result.status === "skipped") return { text: reason ? `跳过了：${reason}` : "跳过了", tone: "muted", reason, pending: false };
  if (result.matched === false) return { text: reason ? `没命中：${reason}` : "没命中", tone: "muted", reason, pending: false };
  if (result.matched === null) return { text: reason ? `判断过了：${reason}` : "判断过了", tone: "muted", reason, pending: false };
  const done = [result.notified ? "已通知你" : "", result.handedToAssistant ? (result.notified ? "也交给了助手" : "已交给助手") : ""].filter(Boolean);
  return done.length
    ? { text: `命中，${done.join("，")}`, tone: "ok", reason, pending: false }
    : { text: "命中，但没有动作交出去", tone: "warn", reason, pending: false };
}

/** 结果是不是这一次变化的：有事件 id 就按 id 对；旧数据没有 id 时按上报的时间对（omem 存的就是扩展报的时间） */
export function watchResultFits(result: WatchResult, change: { at: number; eventId?: string }): boolean {
  return change.eventId ? result.eventId === change.eventId : Math.abs(result.changedAt - change.at) < 1000;
}

/**
 * 最近一次变化后来怎样。本地有这次变化的：结果对得上才说结果，对不上就是还在判断（没连 omem 时是还没交出去）；
 * 本地没有变化正文的（别的浏览器建的）：omem 有结果就说结果。都没有返回 null，卡片上不写这一句。
 */
export function watchVerdict(task: Pick<WatchTask, "lastChange" | "lastResult" | "state">): WatchVerdict | null {
  const change = task.lastChange;
  const result = task.lastResult;
  if (change) {
    if (result && watchResultFits(result, change)) return watchVerdictOf(result);
    if (task.state === "offline" && !change.eventId) return { text: "还没交给 omem，连上以后补发", tone: "muted", reason: "", pending: true };
    return { text: "还在判断", tone: "muted", reason: "", pending: true };
  }
  return result ? watchVerdictOf(result) : null;
}

// ---------- 新旧文字的差别 ----------

export interface WatchDiffParts {
  before: string;
  removed: string;
  added: string;
  after: string;
}

/**
 * 一行摘要用：去掉相同的开头和结尾，中间删了什么、加了什么；前后各留一点上下文（多了用 … 省略）。
 * 归一化以后的文字是一整行（空白都合成了一个空格），按字比对就够看。
 */
export function watchDiffParts(oldText: string, newText: string, context = 16): WatchDiffParts {
  const a = [...oldText];
  const b = [...newText];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const before = a.slice(0, start).join("");
  const after = a.slice(a.length - end).join("");
  return {
    before: before.length > context ? `…${[...before].slice(-context).join("")}` : before,
    removed: a.slice(start, a.length - end).join(""),
    added: b.slice(start, b.length - end).join(""),
    after: [...after].length > context ? `${[...after].slice(0, context).join("")}…` : after
  };
}

/** 按空格切成词；没有空格的（一长串中文）按句读切，免得一整行比不出来 */
function words(text: string): string[] {
  const parts = text.split(/(?<=\s)|(?<=[，。；、！？,.;!?])/).filter(Boolean);
  return parts.length ? parts : text ? [text] : [];
}

/** 词数太多时不做逐词比对（8000 字的两段，平方的表会很大），只按相同的头尾切成三段 */
const LCS_LIMIT = 1200;

/**
 * 展开看的对比（UiDiff 的行）：按词比对，连续相同的、连续删掉的、连续加上的各合成一行；
 * 相同的长段由 UiDiff 折起来。
 */
export function watchDiffLines(oldText: string, newText: string): DiffLine[] {
  const a = words(oldText);
  const b = words(newText);
  const ops: Array<{ kind: DiffLine["kind"]; text: string }> = [];
  const push = (kind: DiffLine["kind"], text: string) => {
    const last = ops[ops.length - 1];
    if (last?.kind === kind) last.text += text;
    else ops.push({ kind, text });
  };
  if (a.length * b.length > LCS_LIMIT * LCS_LIMIT || a.length > LCS_LIMIT * 4 || b.length > LCS_LIMIT * 4) {
    const parts = watchDiffParts(oldText, newText, Number.MAX_SAFE_INTEGER);
    if (parts.before) push("same", parts.before);
    if (parts.removed) push("del", parts.removed);
    if (parts.added) push("add", parts.added);
    if (parts.after) push("same", parts.after);
  } else {
    // 最长公共子序列：从后往前填表，再从前往后走
    const table: Uint16Array[] = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        push("same", a[i]);
        i++;
        j++;
      } else if (j < b.length && (i === a.length || table[i][j + 1] >= table[i + 1][j])) {
        push("add", b[j++]);
      } else {
        push("del", a[i++]);
      }
    }
  }
  // 一行里的删和加挨着时让删在前（读起来是“原来 → 现在”）
  for (let k = 0; k < ops.length - 1; k++) {
    if (ops[k].kind === "add" && ops[k + 1].kind === "del") [ops[k], ops[k + 1]] = [ops[k + 1], ops[k]];
  }
  return ops.map((op) => ({ kind: op.kind, text: op.text.trim() || op.text })).filter((line) => line.text);
}

/**
 * 卡片上那一行摘要（设计稿：“r-88117 审核中 失败 · 退款渠道返回…”）：按词比对的结果，删的、加的照写；
 * 没变的开头只留最后 context 个字、结尾只留前 context 个字，中间没变的长段缩成 …。
 */
export function watchInlineDiff(oldText: string, newText: string, context = 14): DiffLine[] {
  const lines = watchDiffLines(oldText, newText);
  const chars = (text: string) => [...text];
  return lines.map((line, index) => {
    if (line.kind !== "same") return line;
    const text = chars(line.text);
    if (index === 0) return { kind: "same", text: text.length > context ? `…${text.slice(-context).join("")}` : line.text };
    if (index === lines.length - 1) return { kind: "same", text: text.length > context ? `${text.slice(0, context).join("")}…` : line.text };
    return { kind: "same", text: text.length > context * 2 ? `${text.slice(0, context).join("")} … ${text.slice(-context).join("")}` : line.text };
  });
}

// ---------- 选中的内容值不值得观察 ----------

const visible = (text: string) => text.replace(/\s+/g, "").length;

/**
 * 「观察这里」时的提醒：归一化（去掉时间、合并空白，见 watch-text.ts）以后不到 4 个字的：
 * 原文本来就短的是“太少”，原文有字、去掉时间以后没剩几个的是“全是时间”。都只是提醒，照样能建。
 */
export function watchWeakness(rawLength: number, normalized: string): WatchWeak | undefined {
  const left = visible(normalized);
  if (left >= 4) return undefined;
  return rawLength >= 6 && rawLength - left >= 4 ? "time" : "short";
}

// ---------- 分组和角标 ----------

/** 侧边栏「观察」页：这一页上的（规范化地址相同的，后台按标签页列出）和别的页面的，各自按标签排 */
export function groupWatchTasks<T extends Pick<WatchTask, "id">>(all: readonly T[], hereIds: ReadonlySet<string>): { here: T[]; other: T[] } {
  return { here: all.filter((task) => hereIds.has(task.id)), other: all.filter((task) => !hereIds.has(task.id)) };
}

/** 导航角标：有要处理的（失效、没权限）用提醒色的数；没有但这一页上有任务时一个蓝点；都没有不显示 */
export function watchNavStatus(all: readonly Pick<WatchTask, "state">[], hereCount: number): { count?: number; tone?: "warn"; dot?: "accent" } {
  const needs = all.filter(watchNeedsAction).length;
  if (needs) return { count: needs, tone: "warn" };
  return hereCount ? { dot: "accent" } : {};
}

/**
 * 「这一页」上的观察数，以本地为准：本地有的都算；omem 返回的这个地址上的任务里，本地没有的（别的浏览器建的）再加上。
 * omem 的 total 可能比列出来的多，多出来的那部分也当作别处的。
 */
export function hereWatchCount(localIds: readonly string[], remote: { total: number; ids: readonly string[] } | null): number {
  if (!remote) return localIds.length;
  const known = remote.ids.filter((id) => localIds.includes(id)).length;
  return localIds.length + Math.max(0, remote.total - known);
}
