import { bilingual as t } from "../../../lib/bilingual.js";

/** Shared by the role editor and the member's individual choices. */
export type Capability = {
  key: string; scope: "global" | "space"; name: string; description: string;
  area: string; action: string; presets: string[];
  assignment: "role" | "member-assist"; explicitOnly: boolean;
};

export const CAPABILITY_AREAS = [
  { label: t("工作与事项", "Work and items"), areas: ["work", "items", "tracking"] },
  { label: t("用量与工作指标", "Usage and work metrics"), areas: ["insights", "metrics"] },
  { label: t("资料与知识", "Sources and knowledge"), areas: ["sources", "search", "wiki", "memories", "requirements", "designs"] },
  { label: t("助手与技能", "Agents and skills"), areas: ["agents", "profiles", "skills"] },
  { label: t("规则与流程", "Rules and flows"), areas: ["rules", "flows", "listen"] },
  { label: t("运行与编码", "Runs and coding"), areas: ["runs", "code", "uidesign"] },
  { label: t("对话与通知", "Conversations and notifications"), areas: ["conversations", "ask", "notifications"] },
  { label: t("飞书", "Feishu"), areas: ["lark"] },
  { label: t("远程", "Remote access"), areas: ["remote", "emulator"] },
  { label: t("设置与成员", "Settings and members"), areas: ["settings"] },
];
export function groupCapabilities<T extends { area: string }>(catalog: T[]) {
  const root = (c: T) => c.area.split(".")[0];
  const known = new Set(CAPABILITY_AREAS.flatMap(a => a.areas));
  const out = CAPABILITY_AREAS.map(a => ({ label: a.label, caps: catalog.filter(c => a.areas.includes(root(c))) }));
  const rest = catalog.filter(c => !known.has(root(c)));
  if (rest.length) out.push({ label: t("其他", "Other"), caps: rest });
  return out.filter(g => g.caps.length);
}

const labels: Record<string, [string, string]> = {
  "insights.all.view": [t("查看所有成员的用量", "View all members’ usage"), t("只看运行次数、Token 和模型汇总，不能查看他人的运行明细。", "Run counts, tokens and model totals only. Individual runs stay private.")],
  "insights.team.view": [t("查看团队总用量", "View team usage totals"), t("只看全员合计的运行次数、Token 和模型汇总，不含每位成员的明细。", "Team-wide run counts, tokens and model totals, without a per-member breakdown.")],
  "metrics.view": [t("查看工作指标", "View work metrics"), t("查看空间里的工作指标和变化。每个人都能查看自己的用量。", "View metrics and changes in this space. Everyone can see their own usage.")],
  "metrics.edit": [t("管理工作指标", "Manage work metrics"), t("在授权空间创建、修改、删除指标和管理采集。", "Create, edit, delete and collect metrics in the granted spaces.")],
  "tracking.manage": [t("管理团队跟踪", "Manage team tracking"), t("设置这个空间订阅哪些外部单子、用谁的登录读、看板分几列、外部账号是哪位成员、什么情况给提醒、机器人自动进不进需求群。", "Choose the external sources this space follows, whose login reads them, the board columns, who each external account is, what gets a reminder and whether the bot joins requirement groups by itself.")],
  "flows.edit": [t("改流程", "Edit flows"), t("新建、修改和删除归这个空间的流程，去掉事项上团队定死的阶段。通用流程只有主人能改。", "Create, change and delete this space’s flows, and take out stages its flows fix. Shared flows stay the owner’s.")],
  "wiki.review.view": [t("查看 Wiki 审阅内容", "View Wiki reviews"), t("只读查看未决问题、指正和重点文档覆盖情况。", "Read open questions, corrections and document coverage.")],
  "agents.view": [t("查看技能与助手档案", "View skills and agent profiles"), t("阅读共享的已发布技能，查看助手档案和 AI 后端选项。", "Read published shared skills, agent profiles and AI backend options.")],
  "settings.members": [t("管理成员名单", "Manage the member list"), t("管理成员、邀请和成员权限。只有主人能建角色。", "Manage members, invitations and grants. Only the owner can create roles.")],
  "settings.members.view": [t("查看成员配置", "View member settings"), t("只读查看成员配置，不含成员名单。", "Read member settings without access to the member list.")],
  "settings.members.edit": [t("修改成员配置", "Edit member settings"), t("修改可委派的成员配置，不含成员名单和主人专属项。", "Edit delegated settings, excluding the member list and owner-only controls.")],
  "listen.own": [t("观察自己的群", "Monitor own groups"), t("在自己的关注页设置群观察。", "Set up monitoring for your own groups.")],
  "skills.own": [t("建自己的技能", "Create personal skills"), t("创建只有自己的助手会用的技能。", "Create skills for your own assistant.")],
};
export function describeCapability(c: Capability) {
  const [name, description] = labels[c.key] ?? [c.name, c.description];
  return { ...c, name, description };
}
export const assistSwitch = (key: string) => key === "listen.own" ? "listen" : key === "skills.own" ? "skills" : undefined;
export const isAssist = (c: Capability) => c.assignment === "member-assist" || !!assistSwitch(c.key);
export function rolePermissions(permissions: string[], catalog: Capability[], existing: boolean) {
  const assist = new Set(catalog.filter(isAssist).map(c => c.key));
  return permissions.filter(p => p !== "*" && (existing || (!assist.has(p) && !assistSwitch(p))));
}
