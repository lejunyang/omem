import { seqMap } from "../../core/seq.ts";
import { chatName } from "../../loops/chat/owner-now.ts";
import { currentRules } from "../agent/commands/operation-policy.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { OWNER, userName } from "../../core/users.ts";
import { json, truncate } from "../../core/util.ts";

/**
 * The audit trail as a page shows it (设置 → 安全 → 记录): what was done in plain words, to whom or
 * what by name, how it ended, newest first. `audit_events` holds whatever each caller wrote (an action
 * name, a target id, free-form detail); this is the one place that reads it back for a person.
 *
 * Groups: `ops` what the operation rules stopped, asked about or let through and who approved;
 * `identity` what went out in the owner's name or changed how that is decided; `access` people,
 * roles, logins, tokens and shares; `other` the rest (connections, plugins, saved settings).
 */
export const AUDIT_GROUPS = ["ops", "identity", "access", "other"] as const;
export type AuditGroup = (typeof AUDIT_GROUPS)[number];
export type AuditTone = "ok" | "warn" | "danger";
export type AuditRow = {
  id: number; at: string; action: string; group: AuditGroup;
  /** Who did it: a member's name, “你” for the owner seen by the owner, “omem” for the host itself. */
  actor: string;
  /** What happened, a short phrase. */
  text: string;
  /** What it was done to, by name when the id is known: a person, a group, a space, a command line. */
  target: string;
  /** How it ended or the one fact worth a glance: a result, a reason, a role. */
  result: string | null;
  tone: AuditTone | null;
  runId: string | null;
  /** The operation rule that decided it, by its title. */
  rule: string | null;
  /** Everything the caller recorded, for the owner only. */
  detail: Record<string, unknown>;
};

const OPS = "(action like 'command.%' or action like 'http.%' or action like 'file.%' or action like 'tool.%' or action like 'operation.%')";
const IDENTITY = "((action like 'lark.%' and action not like 'lark.identity.%') or action like 'mention-reply.%')";
const ACCESS = "(action like 'user.%' or action like 'role.%' or action like 'space.%' or action like 'token.%' or action like 'invite.%' or action like 'identity.%' or action like 'lark.identity.%' or action like 'share.%' or action like 'agent-accounts.%')";
const WHERE: Record<AuditGroup, string> = { ops: OPS, identity: IDENTITY, access: ACCESS, other: `not (${OPS} or ${IDENTITY} or ${ACCESS})` };
const groupOf = (action: string): AuditGroup =>
  /^(command|http|file|tool|operation)\./.test(action) ? "ops"
    : /^lark\.identity\./.test(action) ? "access"
      : /^(lark|mention-reply)\./.test(action) ? "identity"
        : /^(user|role|space|token|invite|identity|share|agent-accounts)\./.test(action) ? "access" : "other";

/** What each recorded action is, in the owner's words. Anything not listed shows its action name. */
const LABELS: Record<string, string> = {
  "lark.mention-reply": "回复了找你的人",
  "lark.mention-reply.drop": "给找你的人的回复没有发出",
  "lark.command-reply": "私聊指令：以你的身份回复",
  "lark.invite": "拉人或机器人进群",
  "lark.meeting-answer": "在会议里回答了提问",
  "lark.watch.reply": "关注的回复方式",
  "lark.watch.stop": "停止关注",
  "lark.doubao-send.test": "经豆包给自己试发",
  "lark.identity.claim": "认出了成员的飞书身份",
  "mention-reply.promote": "“有人找你”改成自动回复",
  "mention-reply.demote": "“有人找你”退回草稿",
  "mention-reply.rest": "“有人找你”先停拟回复",
  "mention-reply.rest-end": "“有人找你”照常拟回复",
  "user.create": "添加成员", "user.email": "改成员的邮箱", "user.role": "改成员的角色", "user.approve": "批准成员加入",
  "user.disable": "停用成员", "user.enable": "恢复成员", "user.login-any": "成员的登录方式", "user.sign-out": "让成员退出登录",
  "space.member": "空间成员", "space.remove": "移出空间", "space.merge": "合并空间", "space.split": "拆出子空间",
  "role.save": "保存角色", "role.delete": "删除角色",
  "token.cli": "命令行登录", "token.revoke": "撤销令牌",
  "invite.create": "创建邀请", "invite.revoke": "撤销邀请",
  "identity.unlink": "解绑登录身份", "share.review": "分享评审",
  "agent-accounts.remove-all": "清掉成员的 AI 账号",
  "connection.add": "连接应用", "connection.remove": "断开应用", "connection.capture": "应用的采集设置",
  "connection.feature.on": "打开应用的功能", "connection.feature.off": "关掉应用的功能", "connector.app": "配置连接器",
  "image.generate": "调用图片生成模型", "rule.run-as.use": "规则使用已授权的账号",
  "profile.proposal.revise": "修改档案提议", "code.delivery": "处理交办的代码",
  "probe.propose": "提议预查脚本", "probe.save": "确认保存预查脚本",
  "knowledge.assign": "分配知识库采集", "capture.history": "补采历史消息",
  "code.push": "推送代码", "credentials.git": "用本人的 Git 拉取代码", "source.give_back": "把自动归过来的材料还给原来的人",
  "plugin.hook": "插件回调", "object.action": "对平台上的对象操作",
  "operation.rules": "保存操作规则", "command.rules": "保存命令规则",
  "operation.pack.enable": "启用规则包", "operation.pack.disable": "停用规则包", "operation.approve": "批准了一次操作",
  "agents.network-policies": "保存 AI 后端的网络条件", "agents.login.add": "加一个 AI 登录账号", "agents.login.remove": "去掉一个 AI 登录账号",
  "account.team-homing": "归到团队空间的提问设置", "member.capabilities": "成员能用的功能", "modules.update": "开关模块", "context.update": "开关知识种类", "settings.update": "改设置",
  "card.confirm": "确认卡片操作", "card.execute": "执行卡片操作",
  "items.notice-send": "确认事项群提醒",
  "ask.group-step": "在群里的卡片上点了一步", "asks.join_source_chat": "进提问来源的群", "notify.answer": "在通知出口回答提问",
  "browser.answer": "回答浏览器操作的审批", "browser.judge": "判断浏览器发出的请求", "browser.task": "让浏览器做一件事", "browser.skill-rules": "技能带的网站规则",
  "browser.login.propose": "回答登录一个网站的提议", "browser.tabs.plan": "整理标签页", "browser.tabs.propose": "提议整理标签页",
  "browser.lend.ask": "请人借用浏览器", "browser.lend.answer": "回答借用浏览器的请求", "browser.lend.start": "开始借用浏览器", "browser.lend.end": "结束借用浏览器", "browser.lend.run-wide": "借出的浏览器这一轮都放行",
  "capture.filter": "采集过滤条件", "capture.judge": "用哪个模型判断采集", "capture.judged": "纠正采集的判断", "capture.redo": "按新条件重过一遍材料", "capture.setting": "采集设置", "capture.unblock": "恢复采集",
  "capture.rule.add": "添加采集规则", "capture.rule.change": "改采集规则", "capture.rule.order": "调整采集规则的顺序", "capture.rule.remove": "删除采集规则",
  "capture.everyone.add": "添加全局采集规则", "capture.everyone.change": "改全局采集规则", "capture.everyone.order": "调整全局采集规则的顺序", "capture.everyone.remove": "删除全局采集规则", "materials.filter": "材料过滤设置",
  "cloud-identity.whoami": "核对云端登录是谁", "cloud-tools.issue": "给云端 Agent 发工具令牌", "cloud-tools.revoke": "收回云端 Agent 的工具令牌",
  "command.install.request": "申请查询工具", "command.install.decide": "决定安装查询工具",
  "command.install.run": "开始安装查询工具", "command.install.result": "查询工具安装结果",
  "code.install.request": "申请交办工具", "code.install.decide": "决定安装工具", "code.install.revoke": "撤回安装决定",
  "code.install.run": "为交办安装工具", "code.install.result": "交办工具安装结果", "code.install.report": "编码时请求补齐工具",
  "code.recheck": "请求重查当前提交", "code.recheck.result": "完成仓库重查",
  "code.environment.preflight": "检查交办工作区和工具", "code.environment.wait": "等待交办环境恢复", "code.environment.resume": "继续等待中的交办",
  "code.setup": "给交办准备依赖", "code.check": "跑仓库的检查命令", "code.ci.fix": "流水线没过，交回去修", "code.ci.gave-up": "流水线没过，不再自动修", "code.ci.redeliver": "修好以后重新交付",
  "command.protected.settings": "保存受保护的命令", "operation.reject": "没有批准一次操作", "operation.remember": "批准时记住了一项设置", "operation.fact": "认定一种操作是读还是写",
  "connection.doc-capture": "文档的采集设置", "connections.sharing": "应用连接的共享设置",
  "credentials.borrow": "借用登录账号", "credentials.cancel-wait": "不再等人登录", "credentials.command": "借用登录跑命令", "credentials.confirm": "确认借出登录", "credentials.confirm.invite": "拉人进群确认借用登录", "credentials.confirm.join": "进群确认借用登录",
  "credentials.browser.open": "打开了专用浏览器", "credentials.browser.allowed": "允许专用浏览器使用登录", "credentials.browser.denied": "拒绝浏览器登录申请", "credentials.browser.failed": "浏览器登录未完成",
  "credentials.browser.expired": "浏览器登录申请已过期", "credentials.browser.cancelled": "取消浏览器登录申请", "credentials.browser.revoke": "关闭专用浏览器登录",
  "credentials.logout": "退出一个登录", "credentials.owner-login": "放行一轮用你的登录", "credentials.owner-write": "批准后用你的登录写了一次", "credentials.precheck": "用登录预检权限", "credentials.refresh.retry": "续期登录没成，稍后再试", "credentials.sharing": "登录的借用设置",
  "decision-plan.save": "保存判断方案", "decision-plan.revert": "判断方案退回以前的版本", "doubao.artifact": "豆包交了一份产物", "doubao.ask-members": "豆包可以问哪些成员",
  "egress.settings": "保存出网代理设置", "sandbox.settings": "保存沙箱设置", "sandbox.conformance.run": "跑沙箱检查", "sandbox.grant": "沙箱里多放行一处", "sandbox.grant.revoke": "收回沙箱的放行", "sandbox.layer.clear": "清掉沙箱里装的东西",
  "emulator.access": "Android 设备给不给助手操作", "emulator.control": "助手操作 Android 设备", "emulator.manual": "手动操作 Android 设备", "emulator.start": "启动 Android 设备", "emulator.stop": "停止 Android 设备",
  "erasure.confirm": "彻底删除内容", "erasure.again": "再删一遍", "erasure.undo": "撤销删除", "erasure.now": "不等期限，马上删除", "erasure.received": "按另一台设备的删除同步删除", "erasure.rewrite": "改写提到它的内容", "erasure.rewritten": "提到它的内容改写好了", "erasure.wiped": "删除的内容清干净了",
  "erasure.history": "从版本历史里清掉", "erasure.history-restored": "恢复清理前的版本历史",
  "figma.canvas.draw": "在 Figma 画布上画", "figma.canvas.annotate": "在 Figma 画布上标注", "flow.checks": "保存流程的检查", "flow.gate-override": "检查没过，仍然通过", "object.create": "在平台上建单", "request.accept": "接下一个需求", "request.withdraw": "撤回待确认的需求",
  "lark.chat-create": "建群", "lark.chat-manage": "管理群", "lark.guest-answer": "回答了访客", "lark.guest-access": "审批访客使用申请", "lark.invite-own-bot": "把自己的机器人拉进群", "lark.member-added": "新人进群", "lark.recall": "撤回消息", "lark.run-as.write": "以成员的身份写飞书",
  "lark.reception.created": "建了接待群", "lark.reception.link": "接待链接的开关", "lark.reception.named": "接待群按事情改了名", "lark.reception.share-failed": "接待群没能分享出去",
  "line.ask": "在群里问进度的开关", "line.breakdown": "把工作线拆成事项", "line.fold": "工作线并回事项", "line.milestone": "工作线的节点", "line.owner": "换工作线的主人", "line.steward": "工作线的代理负责人", "line.unfold": "撤销并回，恢复工作线", "line.upgrade": "事项升成工作线",
  "line-routine.on": "打开工作线的例行推进", "line-routine.off": "关掉工作线的例行推进", "member-assist.self": "成员改自己的推进设置", "member-progress.ask": "向成员问进度", "team-line.ask": "为团队工作线问成员",
  "topic.adopt": "采用专题定义", "topic.pause": "停用专题", "topic.record": "确认专题补充记录", "topic.record.undo": "撤销专题补充记录",
  "topic.watch.start": "保存专题订阅", "topic.watch.stop": "停止专题订阅",
  "memory.asks": "改记忆能回答的问题", "wiki.asks": "改页面能回答的问题", "wiki.shelve": "收起 Wiki 页", "wiki.unshelve": "恢复收起的 Wiki 页", "wiki.outline": "改 Wiki 的栏目", "wiki.outline.file": "将 Wiki 旧页归入栏目", "wiki.links": "把 Wiki 引用换成可读路径", "range.private": "范围改成仅私下", "range.mine": "范围改成跟着我",
  "plugins.loans": "插件借用权限设置", "plugins.loan.check": "插件借用权限检查",
  "plugin.tool.write": "插件工具写入", "plugins.telemetry": "插件收运行数据的开关", "plugins.telemetry.destination": "运行数据发到哪里", "plugins.trust.permanent": "一直信任插件", "plugins.trust.permanent.off": "不再一直信任插件",
  "queries.create": "存下一个查询", "queries.delete": "删除查询", "queries.preview": "试跑查询", "queries.start": "开始跑查询", "queries.done": "查询跑完了", "queries.failed": "查询没跑成",
  "queries.add": "授权别人用查询", "queries.revoke": "收回查询的授权", "queries.mode": "查询授权要不要先问", "queries.audience": "查询授权给谁看", "queries.pause": "暂停查询的授权", "queries.resume": "恢复查询的授权",
  "reading-pace.set": "指定多久读一次", "reading-pace.clear": "读的节奏改回自动", "remote.grant": "授权使用远程设备", "remote.revoke": "收回远程设备的授权", "remote.device.acquire": "占用远程设备", "remote.device.release": "释放远程设备", "remote.device.renew": "续用远程设备",
  "review.publish": "把评审意见发到平台", "review.resolve": "把平台上的评审意见标成已解决", "study.push": "推送课题的改动",
  "rule.own.create": "给自己建了一条规则", "rule.own.update": "改了自己的规则", "rule.own.delete": "删了自己的规则",
  "rule.guest": "规则交给访客档案回答", "rule.handover": "访客问答交接给助手", "rule.run-as.command": "规则以成员的身份跑命令", "rule.run-as.grant": "同意规则用自己的身份", "rule.run-as.decline": "不同意规则用自己的身份", "rule.run-as.revoke": "收回规则用自己身份的授权",
  "situation.invite": "把人拉进跟进的群", "source.delete": "删除材料", "source.team_file": "把材料归到团队空间", "source.team_return": "把材料从团队空间收回",
  "tracking.receipt": "核对业务验收回执", "tracking.receipt.choice": "设置本轮验收回执的发送方式",
  "tracking.direct": "团队跟踪的通知要不要先确认", "tracking.post": "团队跟踪在群里发了通知", "tracking.push-here": "团队跟踪改由这台设备发", "tracking.settings": "团队跟踪设置", "tracking.source": "团队跟踪的来源",
  "mentions.self": "改自己的“有人找你”设置", "decision-thresholds.self": "改自己的判断门槛",
  "wiki.organize": "按提纲整理 Wiki 目录",
  "wiki.definition.edit": "编辑 Wiki 口径", "wiki.definitions.sync": "同步 Wiki 口径文件", "wiki.definitions.migrate": "把已有口径转入 Wiki",
  "wiki.source.tighten": "收紧了一类来源的新页面名额", "wiki.source.loosen": "放开了一类来源的新页面名额",
};
/** The recorded name in words; a channel's own identities are `<channel>.identity.configured`. Unknown ones stay as recorded. */
export const auditLabel = (action: string) => LABELS[action] ?? (/^[\w-]+\.identity\.configured$/.test(action) ? "按渠道配置认出了成员" : action);
const OP_KIND: Record<string, string> = { command: "命令", http: "HTTP 请求", file: "文件", tool: "工具" };
/** An operation's last word: what the rules or the approver did with it. */
export const OP_VERB: Record<string, { text: string; tone: AuditTone | null }> = {
  allow: { text: "放行", tone: "ok" }, deny: { text: "拒绝", tone: "danger" }, approve: { text: "批准", tone: "ok" },
  ask: { text: "等批准", tone: "warn" }, pending: { text: "还没批准，先返回", tone: "warn" },
  failed: { text: "执行失败", tone: "danger" },
  schedule: { text: "安排到期复核", tone: null }, wake: { text: "到期唤醒", tone: null },
  expire: { text: "审批过期，没有放行", tone: "danger" }, reject: { text: "没有批准", tone: "danger" }, log: { text: "只记录", tone: null },
  execute: { text: "运行", tone: null }, judge: { text: "插件判断", tone: null }, remember: { text: "没能记住这次的批准", tone: "warn" },
};
/** Results some callers wrote as codes. */
const RESULT: Record<string, string> = {
  denied: "拒绝", refused: "没有批准", pending: "等批准", approved: "已批准，放行", allowed: "放行",
  stale: "之前的批准已经不适用", "approver unavailable": "找不到能批准的人",
};

/** A rule without a title, by what it matches. */
function ruleName(m: { kind: string; executable?: string; subcommand?: string[]; host?: string; methods?: string[]; pathRegex?: string; name?: string }) {
  if (m.kind === "command") return [m.executable, ...(m.subcommand ?? [])].join(" ");
  if (m.kind === "http") return [m.methods?.join("/"), m.host].filter(Boolean).join(" ");
  return (m.kind === "file" ? m.pathRegex : m.name) ?? m.kind;
}

const RUN_ID = /^r0m[0-9a-z]{12,}$/;
type Raw = { id: number; at: string; actor: string; action: string; target: string; detail: string };
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function names(app: App, viewer: string) {
  const users = new Map<string, string>(), spaces = new Map<string, string | null>(), chats = new Map<string, string>();
  const user = async (id: string) => {
    if (id === "omem" || id === "system" || id === "hook" || id === "agent") return id === "agent" ? "助手" : "omem";
    if (id === viewer) return "你";
    if (!users.has(id)) users.set(id, await one(app.db, "select 1 from users where id = ?", id) ? await userName(app, id) : id);
    return users.get(id)!;
  };
  const space = async (id: string) => {
    if (!spaces.has(id)) spaces.set(id, (await one<{ name: string }>(app.db, "select name from spaces where id = ?", id))?.name ?? null);
    return spaces.get(id) ?? null;
  };
  const chat = async (id: string) => {
    if (!chats.has(id)) chats.set(id, await chatName(app, id));
    return chats.get(id)!;
  };
  /** A target id as a person reads it: a member, a group, a space; otherwise as recorded. */
  const target = async (raw: string) => {
    if (!raw) return "";
    if (/^o[cu]_\w+$/.test(raw)) return chat(raw);
    if (await one(app.db, "select 1 from users where id = ?", raw)) return user(raw);
    // A run by its title: the row links to it (describe sets runId).
    if (RUN_ID.test(raw)) return truncate((await one<{ title: string }>(app.db, "select title from runs where id = ?", raw))?.title || raw, 60);
    return await space(raw) ?? raw;
  };
  return { user, target };
}

async function describe(app: App, r: Raw, d: Record<string, unknown>, n: ReturnType<typeof names>, rules: Map<string, string>): Promise<Pick<AuditRow, "text" | "target" | "result" | "tone" | "rule" | "runId">> {
  const runId = str(d.runId) ?? str(d.run) ?? (RUN_ID.test(r.target) ? r.target : null);
  const op = LABELS[r.action] ? null : /^(command|http|file|tool)\.([a-z]+)$/.exec(r.action);
  if (op) {
    const verb = OP_VERB[op[2]] ?? { text: op[2], tone: null };
    // The rules deciding “要批准” is a question, not yet an answer.
    const asked = op[2] === "approve" && d.result === "策略判定";
    const said = str(d.result);
    return {
      text: `${OP_KIND[op[1]]} · ${asked ? "要批准" : verb.text}`,
      target: str(d.commandLine) ?? r.target,
      result: !said || said === "策略判定" ? null : RESULT[said] ?? said,
      tone: asked ? "warn" : said && /^(denied|refused|stale|approver unavailable)$/.test(said) ? "danger" : verb.tone,
      rule: str(d.ruleId) ? rules.get(String(d.ruleId)) ?? null : null,
      runId,
    };
  }
  const base = { text: auditLabel(r.action), target: await n.target(r.target), tone: null as AuditTone | null, rule: null as string | null, runId };
  switch (r.action) {
    case "operation.approve":
      return { ...base, target: r.target, tone: "ok", rule: str(d.ruleId) ? rules.get(String(d.ruleId)) ?? null : null, result: str(d.member) ? `给 ${await n.user(String(d.member))}` : null };
    case "lark.mention-reply":
      return { ...base, text: d.by === "owner" ? "你点了发送：回复找你的人" : "自动回复了找你的人", result: str(d.text) ? truncate(String(d.text), 120) : null };
    case "lark.mention-reply.drop":
      return { ...base, tone: "warn", result: [str(d.reason), str(d.note)].filter(Boolean).join("：") || null };
    case "lark.command-reply":
      return { ...base, tone: d.ok === false ? "danger" : null, result: str(d.problem) ?? (str(d.text) ? truncate(String(d.text), 120) : null) };
    case "lark.watch.reply":
      return { ...base, target: (await one<{ name: string }>(app.db, "select name from listen_contexts where id = ?", r.target))?.name ?? r.target, result: d.reply === "auto" ? "以后直接发" : "先给你看" };
    case "lark.watch.stop":
      return { ...base, target: (await one<{ name: string }>(app.db, "select name from listen_contexts where id = ?", r.target))?.name ?? r.target, result: null };
    case "lark.meeting-answer":
      return { ...base, result: str(d.question) ? truncate(String(d.question), 120) : null };
    case "space.split":
      return { ...base, result: `从 ${await n.target(String(d.parent))} 移入 ${d.moved} 份材料，保留 ${d.kept} 份` };
    case "space.member":
    case "space.remove":
      return { ...base, result: [str(d.user) ? await n.user(String(d.user)) : null, str(d.role)].filter(Boolean).join(" · ") || null };
    case "source.give_back":
      return { ...base, target: str(d.title) ?? base.target, result: `还到 ${await n.target(String(d.to))}` };
    case "user.login-any":
      return { ...base, result: d.on ? "可以用任何绑定的方式登录" : "只能用指定的方式登录" };
    case "connection.add": case "connection.remove": case "connection.feature.on": case "connection.feature.off":
      return { ...base, result: [str(d.provider), str(d.feature)].filter(Boolean).join(" · ") || null };
    case "operation.rules": case "command.rules": case "agents.network-policies":
      return { ...base, target: "", result: typeof d.count === "number" ? `共 ${d.count} 条` : null };
    default: {
      const said = str(d.result) ?? str(d.reason) ?? str(d.outcome) ?? str(d.role) ?? str(d.email);
      return { ...base, result: said ? truncate(said, 120) : null };
    }
  }
}

export async function auditRows(app: App, viewer: string, o: { group?: AuditGroup; before?: number; limit?: number } = {}): Promise<{ rows: AuditRow[]; more: boolean }> {
  const limit = Math.max(1, Math.min(200, o.limit ?? 50));
  const where = [o.group ? WHERE[o.group] : "1", o.before ? "id < ?" : "1"].join(" and ");
  const raw = await all<Raw>(app.db, `select id, at, actor, action, target, detail from audit_events where ${where} order by id desc limit ?`, ...(o.before ? [o.before] : []), limit + 1);
  const n = names(app, viewer);
  // Rule titles as they are now: a rule that was since removed shows nothing.
  const rules = new Map<string, string>();
  try { for (const r of currentRules(app)) rules.set(r.id, r.title || ruleName(r.match)); } catch { /* no rules configured */ }
  const rows = await seqMap(raw.slice(0, limit), async (r) => {
    const d = json<Record<string, unknown>>(r.detail, {});
    // What a rule decided happened in someone's run, not by their hand; an approval or a refusal is the person's own.
    const byRule = /^(command|http|file|tool)\./.test(r.action) && !r.action.startsWith("command.install.") && !(/\.(approve|reject)$/.test(r.action) && d.result !== "策略判定");
    const who = await n.user(r.actor), told = await describe(app, r, d, n, rules);
    // Something done to oneself (a login, one's own connection) needs no “to whom”.
    if (told.target === who) told.target = "";
    return { id: r.id, at: r.at, action: r.action, group: groupOf(r.action), actor: byRule && who !== "omem" ? `${who}的运行` : who, ...told, detail: viewer === OWNER ? d : {} };
  });
  return { rows, more: raw.length > limit };
}
