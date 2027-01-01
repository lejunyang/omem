import { computed, reactive, watch } from "vue";
import { get, onServerEvent, onServerResync, type Space } from "./api";
import { dayKey, fmt } from "./lib/time";
import { accessKey, followMe, setSettingsSections } from "./lib/caps";

export type CitationTarget =
  /** `holder`: the material the citation is in (page:…, mem:…, design:<id>@<版本>, finding:…, sf:…, pf:…), so the drawer can say where its passage is now (docs/v2/context/cite-anchors.md §5). */
  | { kind: "source"; id?: string; uri?: string; space?: string; from?: number; to?: number; label?: string; holder?: string }
  | { kind: "memory"; id: string }
  | { kind: "message"; id: string }
  | { kind: "page"; space: string; slug: string; fragment?: string }
  | { kind: "record"; href: string }
  /** A file a delegation or review names, read through the run (its worktree or branch). */
  | { kind: "file"; runId: string; path: string; space?: string; from?: number; to?: number };

function stored(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export const state = reactive({
  spaces: [] as Space[],
  space: stored("omem-space", "personal"),
  unread: 0,
  /** Bumped when a plugin's nav entry changes (settings → 插件), so the nav reloads it. */
  pluginsChanged: 0,
  toasts: [] as { id: number; text: string; kind: "info" | "ok" | "error"; link?: string }[],
  /** Stack of citation targets shown in the side drawer. */
  trail: [] as CitationTarget[],
  palette: false,
  capture: false,
  theme: stored("omem-theme", "auto"),
  /** Who is using the page (src/auth): the owner, or a member with a smaller set of pages. */
  me: null as null | {
    id: string; name: string; role: string; status: string; avatar: string | null; via: string; perms: string[]; spaces: string[] | null; writes: string[] | null; wiki: string[] | null; manages: string[] | null; timezone?: string;
    /** Where they may delegate coding (交办编码): spaces with a repository or holding one, null for every space (lib/caps.ts mayDelegate). */
    delegates: string[] | null;
    /** Why they cannot start one now all the same: only the sandbox may run it and this machine cannot start one. Absent from an older server. */
    delegateBlocked?: string | null;
    /** How others name the owner (src/core/users.ts `nameForOthers`): the owner's own name, or “主人”. Absent from an older server. */
    ownerName?: string;
    /** Plugins that receive this person's run data (src/kernel/modules/plugins/telemetry/telemetry-members.ts); empty for most. Absent from an older server. */
    telemetry?: { name: string; level: "metrics" | "meta" | "content"; content: ("session" | "tool-io" | "messages")[] }[];
    /** Capabilities (src/kernel/identity/capabilities.ts, lib/caps.ts): the global ones, then where each space-scoped one holds ("*" = every space). Absent from an older server. */
    caps?: string[]; spaceCaps?: Record<string, string[] | "*">; ownSpaceCaps?: Record<string, string[] | "*">;
    /** Built-in modules turned off on this server (src/kernel/modules). Absent from an older server. */
    modulesOff?: string[];
    /** They have rules of their own, also after the permission for them was taken back. Absent from an older server. */
    ownRules?: boolean;
  },
});
followMe(() => state.me);
watch(accessKey, () => setSettingsSections(null), { flush: "sync" });

watch(
  () => state.space,
  (v) => {
    try {
      localStorage.setItem("omem-space", v);
    } catch {}
  },
);
watch(
  () => state.theme,
  (v) => {
    document.documentElement.dataset.theme = v === "auto" ? "" : v;
    try {
      localStorage.setItem("omem-theme", v);
    } catch {}
  },
  { immediate: true },
);

/** Space switcher and memory browsing only. Permission and administration screens need the full list. */
export const navigationSpaces = computed(() => state.spaces.filter(s => !s.hiddenInNavigation));

export async function loadSpaces() {
  state.spaces = await get<Space[]>("/api/spaces");
  const shown = navigationSpaces.value;
  if (!shown.some(s => s.id === state.space)) state.space = shown.find(s => s.kind === "personal")?.id ?? shown[0]?.id ?? "personal";
}

export function currentSpace() {
  return state.spaces.find((s) => s.id === state.space) ?? null;
}

let toastId = 0;
export function toast(text: string, kind: "info" | "ok" | "error" = "info", link?: string) {
  const id = ++toastId;
  state.toasts.push({ id, text, kind, link });
  setTimeout(() => {
    const i = state.toasts.findIndex((t) => t.id === id);
    if (i >= 0) state.toasts.splice(i, 1);
  }, kind === "error" ? 8000 : 4500);
}

export function openCitation(target: CitationTarget, replace = false) {
  if (replace) state.trail = [target];
  else state.trail.push(target);
}

let unreadTimer: ReturnType<typeof setTimeout> | undefined;
export async function refreshUnread() {
  try {
    state.unread = (await get<{ unread: number }>("/api/notifications")).unread;
  } catch {}
}

onServerEvent((e) => {
  if (e.type === "notification") {
    // Unread is only what reaches no other channel (core/notify.ts countsAsUnread): ask once the push has had its moment.
    clearTimeout(unreadTimer);
    unreadTimer = setTimeout(() => void refreshUnread(), 4000);
    toast(e.title, "info", e.link ?? undefined);
  }
  if (e.type === "changed" && e.entity === "space") void loadSpaces();
});
// Back from a hidden tab (or a dropped connection): notifications and spaces may have changed.
onServerResync(() => {
  if (!state.spaces.length) return;
  void refreshUnread();
  void loadSpaces().catch(() => {});
});

/** What a source is, in words (search hits, lists). */
export const sourceKindLabel: Record<string, string> = { doc: "文档", code: "代码", chat: "聊天", note: "笔记", web: "网页", image: "图片", conversation: "对话", meeting: "会议", event: "日程", activity: "动态", work: "工作文件" };
export const kindLabel: Record<string, string> = {
  personal: "个人",
  project: "项目",
  repo: "代码仓库",
  learning: "学习",
  topic: "通用",
};
export const runKindLabel: Record<string, string> = {
  "quality-audit": "每晚抽检",
  "outcome-review": "复查回复结果",
  distill: "知识更新建议",
  "distill-scout": "核查口径线索",
  "file-scout": "核查工作文件",
  external: "外部 Agent",
  ask: "问答",
  front: "前台",
  "pair-scout": "Pair 帮查",
  "pair-check": "Pair 交卷检查",
  "pair-watch": "Pair 盯着",
  "pair-second": "Pair 双答第二答",
  "pair-followup": "Pair 补答",
  ingest: "整理新材料",
  archive: "材料归档",
  "archive-rule-draft": "编写归档规则",
  "wiki-plan": "规划目录",
  "wiki-write": "写作页面",
  "wiki-sweep": "按指正排查",
  "wiki-gate": "找出不必单独成页的页面",
  "wiki-lint": "检查页面",
  "wiki-organize": "整理 Wiki 目录",
  heartbeat: "巡检",
  dream: "整理记忆",
  code: "交办编码",
  review: "评审",
  tutor: "生成卡片",
  sync: "同步目录",
  brief: "简报",
  curate: "筛选关注群",
  "ingest-shadow": "对比整理",
  "memory-review": "复核记忆",
  "note-review": "复核材料标注",
  "memory-organize": "整理记忆目录",
  "agent-followup": "消化结论",
  "thread-summary": "会话摘要",
  "learn-feed": "学习出卡",
  agent: "Agent 档案",
  guest: "访客提问",
  "lark-guest-trial": "访客试答",
  "lark-command": "私聊指令",
  "lark-resource-parse": "解析附件",
  "rule-fire": "规则（等待后）",
  "rule-script": "规则脚本",
  "profile-review": "复盘",
  "flow-review": "复盘流程",
  "role-merge": "合并角色",
  "peer-agent": "设备的外部 Agent",
  "peer-trial": "别的设备派来的试验",
  "peer-work": "别的设备派来的任务",
  replay: "夜间复盘",
  "replay-arm": "复盘重答",
  "replay-judge": "复盘评判",
  eval: "评测",
  "eval-arm": "评测重答",
  "eval-judge": "评测评判",
  mention: "有人找你",
  "problem-follow": "在跟的问题",
  "first-look": "帮你回复",
  probe: "预查",
  "queries-preview": "试查共享查询",
  "item-takeover": "接手下一步",
  "flow-reconcile": "核对流程进展",
  "flow-blocker-check": "卡点复核",
  "item-deadline-check": "临期预查",
  "skill-organize": "整理技能",
  "item-settle": "事项收尾",
  "item-follow": "跟进事项",
  "commit-claim": "认领提交",
  "miss-scout": "核查遗漏",
  "asks-backfill": "补写问法",
  triage: "分诊",
  "listen-triage": "关注分诊",
  "intake-meeting-check": "会议查证",
  digest: "整理存量材料",
  "kb-scout": "检查知识库",
  wake: "唤醒",
  "listen-coach": "复查关注",
  "tab-plan": "整理标签页",
  "wiki-resolve": "处理 Wiki 分歧",
  "work-state": "整理工作近况",
  design: "技术方案",
  "req-split": "拆分需求",
  "coding-tour": "代码导读",
  "coding-trial": "试着去掉代码",
  "speaking-review": "复盘口语练习",
  "ai-policy-draft": "起草 AI 规则",
  "flow-stage": "流程阶段",
  "flow-runner": "推进流程",
  "flows-request": "发起流程",
  "study-trial": "研究试验",
  supervise: "长任务跟进",
};
export const statusLabel: Record<string, string> = {
  queued: "排队中",
  running: "进行中",
  done: "完成",
  failed: "失败",
  cancelled: "已取消",
  open: "进行中",
  waiting: "等待中",
  snoozed: "稍后",
  cancelled_item: "已取消",
  active: "有效",
  superseded: "已被更正",
  retracted: "已撤回",
};
/** A run's status as shown; a turn whose messages the running turn took (steer.ts) reads as merged, not cancelled. */
export function runStatusText(r: { status: string; output?: Record<string, unknown> | null }) {
  if (r.status === "cancelled" && r.output?.steeredInto) return "已并入进行中的一轮";
  return statusLabel[r.status] ?? r.status;
}
export const memoryKindLabel: Record<string, string> = {
  fact: "事实",
  agreement: "约定",
  preference: "偏好",
  experience: "经验",
  person: "人物",
  decision: "决定",
};
export const itemKindLabel: Record<string, string> = {
  todo: "待办",
  waiting: "等待回复",
  reminder: "提醒",
  watch: "关注",
  decision: "待决定",
  line: "工作线",
};

export function fmtTime(iso: string | null | undefined, withTime = true) {
  if (!iso) return "";
  const sameDay = dayKey(iso) === dayKey(Date.now());
  const opts: Intl.DateTimeFormatOptions = sameDay ? { hour: "2-digit", minute: "2-digit" } : withTime ? { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" } : { year: "numeric", month: "numeric", day: "numeric" };
  return (sameDay ? "今天 " : "") + fmt(iso, opts);
}

export function relTime(iso: string | null | undefined) {
  if (!iso) return "";
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (Math.abs(diff) < 60) return "刚刚";
  const fut = diff < 0;
  const a = Math.abs(diff);
  const s = a < 3600 ? `${Math.round(a / 60)} 分钟` : a < 86400 ? `${Math.round(a / 3600)} 小时` : `${Math.round(a / 86400)} 天`;
  return fut ? `${s}后` : `${s}前`;
}
