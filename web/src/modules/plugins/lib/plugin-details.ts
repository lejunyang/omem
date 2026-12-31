import type { MaterialWords } from "./materials";
import { state } from "../../../store";
import { declaredLine, type PluginTelemetry as PluginTelemetryState, type TelemetryDeclared } from "./telemetry";

/**
 * Settings → 插件 (docs/v2/plugins.md): installing someone else's plugin (an npm package or a GitHub tag),
 * turning plugins on and off, trusting the code of plugins in the data directory (and withdrawing it),
 * updating or removing installed ones. A card's face says what the plugin is, whether it is on and what
 * waits for the owner (trust, a callback without a secret, a failed delivery); what it may do and what it
 * brings (tools, profiles, skills, services, callbacks, its directory) is under 详情.
 * Its callbacks (api.hook): the address to give the platform (at `webUrl` when configured), the secret made
 * here and shown once, and the latest deliveries.
 */
export type Delivery = { id: string; receivedAt: number; status: string; attempts: number; durationMs: number | null; error: string | null; retryAt: number | null; duplicates: number };
export type Hook = { name: string; label: string | null; headerPath: string; url: string | null; secretHeader: string; ack: "first" | null;
  rateLimit: { perMinute: number; burst?: number }; secret: { createdAt: string; usedAt: string | null } | null;
  lastDelivery: { at: number; status: string; error: string | null } | null;
  lastRefused?: { at: number; status: number; count: number } | null };
export type Service = { name: string; description: string; command: string; running: boolean; startedAt: string | null; streams: number; log: string[] };
export type Plugin = {
  loanRules?: number;
  id: string;
  name: string;
  description: string;
  source: "builtin" | "data";
  /** Linked for development (omem plugin link): read where it is, trusted by directory. */
  linked?: boolean;
  /** Its blocks on omem's own pages (api.slot). */
  slots?: { at: string; block: string }[];
  dir: string | null;
  icon: string;
  iconChosen: boolean;
  trust: "builtin" | "none" | "trusted" | "required" | "changed";
  agents: { name: string; description?: string }[];
  skills: string[];
  spaces: { id: string; name: string; status: string }[];
  settings: boolean;
  flows?: { id: string; added: boolean; kept: boolean; exists: boolean; error: string | null }[];
  rules: { file: string; id: string | null; name: string; enabled: boolean; created: boolean; error?: string | null }[];
  mcp: { name: string; added: boolean; missing: string[] }[];
  /** 场景包带来的回答方式和提纲模板。 */
  answers: { kind: "audiences" | "templates"; id: string; status: "pending" | "added" | "kept" | "deleted" | "failed"; builtin: boolean; error: string | null }[];
  outlines: { name: string; errors: string[] }[];
  tools: string[];
  page: { title: string } | null;
  services: { name: string; description: string; command: string }[];
  streams: { name: string; service: string }[];
  hooks?: Hook[];
  enabled: boolean;
  runMode: "isolated" | "inprocess" | null;
  /** Trusted for good: later code changes load without asking again. */
  permanentTrust?: boolean;
  version: string | null;
  installed: { source: string; version: string; installedAt: string } | null;
  /** AI backends it declares (docs/v2/plugins.md 声明式 ACP 后端): the command is code, read before trusting. */
  backends?: { id: string; name: string; command: string; args: string[] }[];
  /** 插件上报 (docs/v2/kernel/plugin-telemetry.md): null when it declares none; only the owner gets it. */
  telemetry?: PluginTelemetryState | null;
  permissions: { telemetry?: TelemetryDeclared; flow?: { signal?: boolean; run?: boolean; gate?: boolean }; tools: { name: string; write: boolean; approval: boolean }[]; writes: boolean; hostTools: string[]; providers: string[]; platforms: string[]; agentLogin?: string[]; credential?: boolean; material?: MaterialWords | null; uses: string[]; services: string[]; space: string | null };
};

// ------------------------------------------------------------------ what a plugin may do and brings

export const ANSWER_KIND = { audiences: "给谁看", templates: "消息模板" };
export function answerStatus(a: Plugin["answers"][number]) {
  if (a.status === "failed") return `没有加入：${a.error}`;
  if (a.status === "added") return a.builtin ? "已加入，盖过内置的那份" : "已加入";
  return { kept: "已有，保留你的", deleted: "已删除，不再自动加入", pending: "尚未加入" }[a.status];
}

/** Its own tools, in one line (the trust dialog). */
function toolLine(p: Plugin) {
  const m = p.permissions;
  const writes = m.tools.filter((t) => t.write).map((t) => t.name);
  if (m.tools.length) return `自己的工具 ${m.tools.length} 个${writes.length ? `，其中会写入的：${writes.join("、")}` : "，都只读"}${m.tools.some((t) => t.approval) ? "；有的每次要你批准" : ""}`;
  return m.writes ? "声明了会写入的工具（代码还没运行，看不到具体是哪些）" : "";
}
/** Commands it runs on this machine that are not one of its services (those show their own command): MCP ones. */
const otherCommands = (p: Plugin) => p.permissions.services.filter((c) => !p.services.some((s) => s.command === c));
/** What else it may do, besides its tools: each a sentence. `detail`: leave out what 详情 shows elsewhere. */
export function permissionNotes(p: Plugin, detail = false) {
  const m = p.permissions;
  const commands = detail ? otherCommands(p) : m.services;
  return [
    m.providers.length ? `带来可连接的平台：${m.providers.length > 6 ? `${m.providers.length} 个` : m.providers.join("、")}` : "",
    m.platforms.length ? `给这些平台加读取和同步：${m.platforms.map((x) => x.replace(/^connect-/, "")).join("、")}` : "",
    m.agentLogin?.length ? `给成员登录这些 AI 后端，把凭据写进他们的账号目录：${m.agentLogin.join("、")}` : "",
    m.credential ? "给成员登记凭据：成员授权一次，凭据写进他们的账号目录，供给 AI 后端和命令行" : "",
    m.material ? `会看到采集进来的原文：${m.material.kinds.join("、")}，在${m.material.moments.join("、")}；能做的：${m.material.can.join("、")}。你在下面打开“处理材料”以后才开始看。隔离运行的插件照样能联网，omem 拦不住它把看到的发出去` : "",
    m.uses.length ? `以你的身份调用：${m.uses.join("、")}` : "",
    commands.length ? `在这台机器上运行：${commands.join("；")}` : "",
    m.space && !(detail && p.spaces.length) ? `用自己的空间 ${m.space}` : "",
    m.flow && (m.flow.signal || m.flow.run || m.flow.gate) ? `参与流程：${[m.flow.signal ? "判断阶段是否做完" : "", m.flow.run ? "执行你交给它的阶段（每次要你在确认卡上启用）" : "", m.flow.gate ? "阶段交结果前再检查一遍" : ""].filter(Boolean).join("、")}` : "",
  ].filter(Boolean);
}
/** Everything it may do, for the trust dialog. */
export function permissionLines(p: Plugin) {
  const m = p.permissions;
  return [toolLine(p), m.hostTools.length ? `它的 Agent 还能用：${m.hostTools.join("、")}` : "", ...permissionNotes(p), m.telemetry ? declaredLine(m.telemetry) : ""].filter(Boolean);
}
/** The grant is the owner's alone (PUT /api/plugins/:id/telemetry); anyone else sees it as it is. */
// 改上报授权的接口只给本人；有设置管理权的成员也只能看。
export const telemetryReadonly = () => !!state.me && state.me.role !== "owner";
export function setTelemetry(p: Plugin, t: PluginTelemetryState) {
  p.telemetry = t;
}

/** What it brings, counted: “页面 · 2 个档案 · 9 个工具”. */
export function summary(p: Plugin) {
  const n = (count: number, unit: string) => (count ? `${count} ${unit}` : "");
  return [
    p.page ? "页面" : "",
    n(p.agents.length, "个档案"),
    n(p.skills.length, "个技能"),
    n(p.permissions.tools.length || p.tools.length, "个工具"),
    n(p.rules.length, "条规则"),
    n(p.flows?.length ?? 0, "个流程"),
    n(p.spaces.length, "个空间"),
    n(p.mcp.length, "个 MCP"),
    n(p.answers.length, "份回答方式"),
    n(p.outlines.length, "套目录提纲"),
    n(p.backends?.length ?? 0, "个 AI 后端"),
    n(p.services.length, "个服务"),
    n(p.hooks?.length ?? 0, "个回调"),
    n(p.slots?.length ?? 0, "个页面块"),
    n(p.permissions.providers.length, "个可连接的平台"),
    n(p.permissions.platforms.length, "个平台的读取和同步"),
  ].filter(Boolean).join(" · ");
}

/** Whether 详情 would show anything: without it the card has no 详情 toggle. Mirrors the sections below. */
export function hasDetail(p: Plugin) {
  const m = p.permissions;
  return !!(
    m.tools.length || m.writes || m.hostTools.length || permissionNotes(p, true).length ||
    p.page || p.slots?.length || p.agents.length || p.skills.length || p.backends?.length || p.spaces.length ||
    p.flows?.length || p.rules.length || p.mcp.length || p.answers.length || p.outlines.length || p.dir || p.installed || p.linked ||
    (p.trust === "trusted" && p.runMode) || (m.credential && p.source === "data") ||
    p.services.length || p.hooks?.length
  );
}

/** Short, where it came from: 内置 / 开发中 / npm · 1.2.0. The full source is in 详情. */
export function sourceTag(p: Plugin) {
  if (p.source === "builtin") return { text: "内置", tone: "", title: "随 omem 更新" };
  if (p.linked) return { text: "开发中", tone: "accent", title: "omem plugin link 链接的目录：不复制，改了就重新加载；只在这台设备上" };
  if (p.installed) {
    const s = p.installed.source;
    const kind = s.startsWith("github:") ? "GitHub" : s.startsWith("npm:") ? "npm" : "本地";
    return { text: [kind, p.installed.version || p.version].filter(Boolean).join(" · "), tone: "", title: s };
  }
  return { text: "数据目录", tone: "", title: "放在数据目录 plugins/ 里的插件" };
}

export const SLOT_WORDS: Record<string, string> = { "item.panel": "事项页侧栏", "flow.stage": "流程阶段下面", today: "今日页" };
export const RUN_MODE = { isolated: "隔离运行：单独的进程，只能读它自己的目录", inprocess: "在 omem 里运行：用 omem 的全部权限" };
