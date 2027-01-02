import type { ChannelEvent } from "../../kernel/channels/events.ts";
export type { ChannelEvent } from "../../kernel/channels/events.ts";
import { COMMAND_TIMEOUT_SEC } from "../../core/util.ts";
import { z } from "zod";
import { classSchema } from "../../kernel/agent/ai/ai-policy-schema.ts";
import { OPS, type ConditionOf, type LeafOf, type Op } from "../../kernel/base/conditions.ts";

/**
 * Rules: "when this happens, have this done". See docs/v2/loops/rules.md.
 *
 * Conditions are a small JSON language the host evaluates itself — what a rule "compiled to
 * code" means here. The model may write them from the owner's words; it never writes a program
 * the host runs.
 */

export const FIELDS = {
  "chat.id": "群 / 会话 id",
  "chat.name": "群名",
  "chat.kind": "会话类型（group / p2p）",
  "chat.event": "群变化（updated / disbanded / member-added）",
  "chat.bots": "群里的机器人（名字）",
  "chat.users": "群里的 omem 用户数（含本人）",
  "chat.hasOwnBot": "群里有 omem 自己的机器人（按应用 id 判断，不看名字）",
  "sender.name": "发送人",
  "sender.email": "发送人邮箱",
  "sender.kind": "发送人类型（owner / user / bot）",
  "sender.guest": "发送人是访客",
  "member.kind": "进群的人（owner 本人 / user 成员 / guest 访客）",
  "member.name": "进群人的名字",
  "message.text": "消息内容",
  "message.type": "消息类型（text / post / interactive 卡片 / image / file…）",
  "message.mentionsOwner": "@ 了本人",
  "message.mentionsBot": "@ 了 omem 机器人",
  "message.inTopic": "在话题里",
  "message.cardTitle": "卡片标题",
  "message.labels": "消息上的标签（处理插件贴的，或“含账号或密钥”这类）",
  "meeting.title": "会议标题",
  "meeting.no": "会议号（9 位）",
  "meeting.participants": "参会人（名字：你入会时和之后十分钟内在会里的人）",
  "meeting.participantCount": "在会人数（入会时和之后十分钟内，不算机器人）",
  "meeting.invitedCount": "会邀人数（日程邀请的人，群按成员算，不算会议室和拒绝的）",
  "meeting.host": "主持人",
  "meeting.chat": "在哪个群里发起的（群名；只有机器人所在的群里发起的会议有）",
  "meeting.startedBy": "在群里发起会议的人",
  "meeting.ownerIn": "你在会上（你入会时成立；群里有人发起、你还没进会时不成立）",
  "doc.title": "文档标题",
  "doc.type": "文档类型（docx 文档 / sheet 电子表格 / bitable 多维表格）",
  "doc.url": "文档链接",
  "doc.location": "文档所在（知识库和目录，或云空间文件夹）",
  "doc.space": "文档存在 omem 的哪个空间（空间 id）",
  "change.kind": "变化类型（edit 内容编辑 / comment 评论 / record 多维表格记录 / field 多维表格字段）",
  "change.text": "变化的内容（新增和删掉的文字、评论、记录的前后值）",
  "change.added": "新增的文字（编辑时）",
  "change.sheet": "电子表格的工作表名（每个新增或改动的行单独触发）",
  "change.row": "电子表格的行号（表头是第 1 行）",
  "change.recordId": "多维表格记录 id（每条记录单独触发）",
  "change.tableId": "多维表格的数据表 id",
  "change.action": "行或记录的变化（added 新增 / edited 修改 / deleted 删除，电子表格只有前两种）",
  "change.editor": "修改人 / 评论人（名字；多维表格记录是这条记录的修改人）",
  "change.editorEmail": "修改人 / 评论人邮箱",
  "change.editorId": "修改人的飞书 id（机器人能用它 @ 这个人）",
  "change.byOwner": "是本人改的（这次的修改人只有本人；不知道修改人时不成立）",
  "change.mentions": "这次变化里被 @ 的人（名字）",
  "change.mentionsOwner": "这次变化 @ 了本人",
  "change.mentionsBot": "这次变化 @ 了 omem 机器人",
  "object.kind": "对象类型（全名，如 github:pull-request）",
  "object.title": "对象标题",
  "object.status": "新状态（状态标识，如 merged）",
  "object.from": "原来的状态（状态标识）",
  "object.link": "对象链接",
  "object.items": "关联的事项（标题）",
  "object.change": "变化（status 状态变了 / updated 状态没变、有更新 / new 新单子进来）",
  "object.note": "这次变了什么（插件给的一句话，有更新时常有）",
  "omem.type": "事件（run.done 运行结束 / run.failed 运行失败 / review.done 评审结束 / code.applied 交办已应用 / code.discarded 交办已丢弃 / ask.answered 提问已回答 / ask.expired 提问已失效 / item.created 新事项 / item.status 事项状态变了 / flow.stage 流程阶段变了 / plugin.signal 插件信号 / browser.watch.changed 网页观察内容变了 / metric.crossed 工作指标越过门槛 / metric.back 工作指标回到门槛内）",
  "omem.watchId": "观察任务 id",
  "omem.label": "观察任务的标签",
  "omem.url": "观察页面的地址",
  "omem.condition": "本人写的变化条件",
  "omem.oldText": "变化前的网页文字（外来材料）",
  "omem.newText": "变化后的网页文字（外来材料）",
  "omem.title": "标题（运行、事项、问题、阶段、指标名……）",
  "omem.kind": "类型（运行类型 / 事项类型 / 插件信号的 kind / 指标是 worse 变差、better 向好，没定好坏的没有）",
  "omem.profile": "运行的档案（Agent）",
  "omem.space": "所在空间（空间 id）",
  "omem.via": "运行怎么来的（chat / rule / schedule / flow / mention… ；系统自己的是 system）",
  "omem.status": "新状态（事项状态；阶段 doing / waiting-owner / blocked / done / skipped；评审结论 approved / changes-requested）",
  "omem.from": "原来的状态",
  "omem.item": "关联的事项（标题）",
  "omem.flow": "流程 id",
  "omem.stage": "阶段 id",
  "omem.repo": "仓库（空间 id）",
  "omem.branch": "分支",
  "omem.text": "内容（运行的结论或错误、问题和回答、信号的内容）",
  "omem.plugin": "插件 id（插件信号）",
  "omem.newFindings": "新问题数（评审结束）",
  "omem.fixed": "上一轮的问题已修几条（复审）",
  "omem.still": "上一轮的问题仍在几条（复审）",
  "omem.side": "指标偏在哪边（up 比平时高 / down 比平时低；回到门槛内的是之前偏的那边）",
  "omem.value": "指标现在的数",
  "omem.usual": "指标平时的数",
  "omem.change": "指标比平时差百分之几（不分高低，30 就是 30%；平时是 0 的没有）",
  "omem.dims": "指标是按什么拆开的哪一份（如 平台=新,端=PC；总数是空的）",
  "omem.day": "指标是哪天的数（2026-01-05；按小时取的带时间）",
} as const;
export type Field = keyof typeof FIELDS;
/** Which fields each trigger has: a meeting has no chat or message, a message no meeting, a document change, an object's state or omem's own event none of those. */
export const EVENT_FIELDS: Record<"message" | "member-added" | "meeting" | "doc" | "object" | "omem", Field[]> = {
  message: (Object.keys(FIELDS) as Field[]).filter((f) => /^(chat|sender|message)\./.test(f)),
  "member-added": (Object.keys(FIELDS) as Field[]).filter((f) => /^(chat|member)\./.test(f)),
  meeting: (Object.keys(FIELDS) as Field[]).filter((f) => f.startsWith("meeting.")),
  doc: (Object.keys(FIELDS) as Field[]).filter((f) => /^(doc|change)\./.test(f)),
  object: (Object.keys(FIELDS) as Field[]).filter((f) => f.startsWith("object.")),
  omem: (Object.keys(FIELDS) as Field[]).filter((f) => f.startsWith("omem.")),
};

/** What happens inside omem that a rule can be about (trigger `omem`, src/loops/rules/omem-events.ts). */
export const OMEM_TYPES = ["run.done", "run.failed", "review.done", "code.applied", "code.discarded", "ask.answered", "ask.expired", "item.created", "item.status", "flow.stage", "plugin.signal", "browser.watch.changed", "metric.crossed", "metric.back"] as const;
export type OmemType = (typeof OMEM_TYPES)[number];
export const OMEM_TYPE_LABEL: Record<OmemType, string> = {
  "run.done": "运行结束", "run.failed": "运行失败", "review.done": "评审结束", "code.applied": "交办已应用", "code.discarded": "交办已丢弃",
  "ask.answered": "提问已回答", "ask.expired": "提问已失效", "item.created": "新事项", "item.status": "事项状态变了", "flow.stage": "流程阶段变了", "plugin.signal": "插件信号", "browser.watch.changed": "网页观察内容变了",
  "metric.crossed": "工作指标越过门槛", "metric.back": "工作指标回到门槛内",
};
/**
 * One thing that happened inside omem, as a rule sees it. `id`: what it is about (a run, an item, a
 * question), with `status` the dedupe key; `ruleId`: the rule whose run this came from, which never
 * hears of it again.
 */
export type OmemFacts = {
  type: OmemType; id: string; title: string; kind?: string; profile?: string; space?: string; via?: string; status?: string; from?: string;
  item?: { id: string; title: string }; flow?: string; stage?: string; repo?: string; branch?: string; text?: string; plugin?: string;
  watchId?: string; label?: string; url?: string; condition?: string; oldText?: string; newText?: string;
  newFindings?: number; fixed?: number; still?: number; runId?: string; ruleId?: string; link?: string;
  side?: "up" | "down"; value?: number; usual?: number; change?: number; dims?: string; day?: string;
};
export { OPS, type Op };
export type Leaf = LeafOf<Field>;
export type Condition = ConditionOf<Field>;

const leafSchema = z.object({
  field: z.enum(Object.keys(FIELDS) as [Field, ...Field[]]),
  op: z.enum(OPS),
  value: z.union([z.string(), z.boolean(), z.array(z.string())]),
});
export const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([leafSchema, z.object({ all: z.array(conditionSchema) }), z.object({ any: z.array(conditionSchema) }), z.object({ not: conditionSchema })]),
);

function isMeetingCondition(c: Condition): boolean {
  if ("field" in c) return c.field.startsWith("meeting.");
  if ("not" in c) return isMeetingCondition(c.not);
  const parts = "all" in c ? c.all : c.any;
  return parts.length > 0 && parts.every(isMeetingCondition);
}

const reply = z.enum(["none", "draft", "auto"]);
/**
 * How a rule's agent may speak. none: its conclusion goes to the owner only. draft: what it says in
 * the chat is a draft the owner confirms. auto: it answers in the chat (its topic), process visible.
 * silent: it reads the discussion and investigates without showing anything; it posts only when it
 * decides to (a conclusion, a question for missing information) and then follows that topic.
 */
export const agentReply = z.enum(["none", "draft", "auto", "silent"]);
export const actionSchema = z.discriminatedUnion("type", [
  /**
   * allowUrgent / allowPrivate: what its messages in the chat may do beyond posting — buzz people
   * (urgent, in-app) and messages only some members see. Off unless the rule says so; when to use
   * them is the rule's own words (description, task).
   */
  z.object({
    type: z.literal("agent"),
    spec: z.string().default("assistant"),
    space: z.string().transform(v => v || undefined).optional(),
    task: z.string().default(""),
    /** 消息模板的 id（src/kernel/agent/answer/）；不填按档案的，再没有就是“问答”。 */
    template: z.string().trim().max(48).transform(v => v || undefined).optional(),
    /** 写文档时按哪一份文档模板；不填按档案的，再没有就是不指定。 */
    docTemplate: z.string().trim().max(48).transform(v => v || undefined).optional(),
    /** 开头列的材料先从哪个 Wiki 栏目里挑，写成“空间/栏目 id”；不填和平时一样。 */
    section: z.string().trim().max(200).transform(v => v || undefined).optional(),
    ownTopic: z.boolean().default(false),
    reply: agentReply.optional(),
    handover: z.union([z.literal(true), z.object({ thread: z.enum(["new", "continue"]).default("new") })]).optional(),
    hideThinking: z.boolean().optional(),
    failureTo: z.enum(["owner", "chat"]).optional(),
    allowUrgent: z.boolean().optional(),
    allowPrivate: z.boolean().optional(),
    /**
     * Triggers in the same chat share a serial lane and agent session, unless false.
     */
    merge: z.boolean().optional(),
    /** Combined replies may steer into the current turn; separate replies keep one turn per trigger. */
    mergeReply: z.enum(["combined", "separate"]).optional(),
    category: classSchema.optional(),
    /** The owner's pick of AI for this rule's runs (backend id, optional model and effort); without it the profile's own. */
    ai: z
      .object({ profile: z.string().trim().min(1), model: z.string().trim().optional(), effort: z.string().trim().optional() })
      .transform((v) => ({ profile: v.profile, ...(v.model ? { model: v.model } : {}), ...(v.effort ? { effort: v.effort } : {}) }))
      .or(z.string().min(1).transform(profile => ({ profile } as { profile: string; model?: string; effort?: string })))
      .optional(),
    /** The host's mark: the owner picked `ai` themself (the rules page, or by name in the turn that saved it), so it is used even where the AI rules leave it out. */
    aiNamed: z.boolean().optional().transform((v) => v || undefined),
    /** The owner's 完全访问 for these runs: commands outside the backend's sandbox, no approvals. Only the owner sets it, on the rules page. */
    fullAccess: z.boolean().optional(),
    /**
     * Members whose identity the run may switch to, one after another (rules/run-as.ts): each must have
     * agreed on the card omem sends them. Only the owner lists them (rules page, or the owner's own turn).
     */
    runAs: z.array(z.string().trim().min(1)).max(20).optional().transform((v) => (v?.length ? [...new Set(v)] : undefined)),
    /**
     * Any member may be switched to, not only those listed: someone the run first wants (a card naming
     * them, say) is asked then, and is used once they agree. Only the owner turns it on.
     */
    runAsAnyone: z.boolean().optional().transform((v) => v || undefined),
    /**
     * Whom the run works for once it switched to a member. `owner` (default): it only uses their logins
     * and gathers for the owner (results, approvals and notices stay the owner's). `member`: it works for
     * that member — only their spaces, approvals for the caller and notices go to them, plugins see them.
     */
    runAsFor: z.enum(["owner", "member"]).optional().transform((v) => (v === "member" ? v : undefined)),
    /**
     * 快速通道 (rules/first-look.ts, docs/v2/loops/first-look.md): `firstLook` runs the named `probes`, then a
     * fast model, and this agent only when that asks to look deeper. `firstTo`: where the first look's
     * message goes (the chat, the owner's private chat, a card in the group only the owner sees);
     * unset, settings `firstLook.to`.
     */
    firstLook: z.boolean().optional(),
    probes: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
    firstTo: z.enum(["chat", "dm", "ephemeral"]).optional(),
  }).transform(a => ({ ...a, reply: a.reply ?? (a.handover ? "draft" : "none") })),
  z.object({ type: z.literal("guest"), spec: z.string().trim().min(1) }),
  z.object({ type: z.literal("watch"), spec: z.string(), on: z.enum(["all", "mention", "keyword"]).default("mention"), pattern: z.string().optional(), reply: reply.default("draft") }),
  /**
   * 交给关注: hand the event to a 「关注」 (channels/listen.ts, its id): it lands in that 关注's conversation
   * like a message of its groups, and its handler takes it up with its brief, cases and lessons.
   */
  // adopt: the group it came from joins the 关注 (later messages come too) until its problems are closed and it went quiet (listen.ts `adoptChat`).
  z.object({ type: z.literal("context"), context: z.string().trim().min(1), adopt: z.boolean().optional() }),
  z.object({ type: z.literal("invite-bot") }),
  /** 建一件事项、按一份流程开始（rules/steps/items.ts）：宿主照做，不经模型。`title` 空着用触发的标题，`owner` 空着归规则的账号。 */
  z.object({ type: z.literal("create-item"), title: z.string().trim().max(200).default(""), owner: z.string().trim().max(200).optional().transform((v) => v || undefined) }),
  z.object({ type: z.literal("start-flow"), flow: z.string().trim().min(1, "选一份流程").max(100) }),
  /**
   * Post the triggering message (with where it came from and the owner's `note`) into another chat
   * through omem's bot. A group the bot is not in gets it added as the owner first; a person's private
   * chat gets a group of the owner, that person and the bot, made once as the owner (forward.ts).
   * Only the owner sets the target, on the rules page.
   */
  z.object({
    type: z.literal("forward"),
    /** `origin`: back to the chat the trigger came from (a reply under it in a group; for a private chat, a group with that person). */
    to: z.object({ chatId: z.string().trim().default(""), name: z.string().default(""), kind: z.enum(["group", "p2p", "origin"]) }),
    note: z.string().default(""),
  }),
  /**
   * Wait for a new message in another chat (a code bot's private chat): it is read every 10 seconds for
   * up to `minutes`; the first one after the trigger that matches (`contains`, or the regex `matches`)
   * is what the actions after this pass on. None in time: tell the owner (`onTimeout: notify`) or nothing.
   */
  z.object({
    type: z.literal("wait-message"),
    chatId: z.string().trim().min(1),
    name: z.string().default(""),
    minutes: z.number().int().min(1).max(30).default(5),
    contains: z.string().default(""),
    matches: z.string().default(""),
    onTimeout: z.enum(["notify", "none"]).default("notify"),
  }),
  z.object({ type: z.literal("capture") }),
  /** `quiet`: only a line among the notifications in omem, never pushed (someone's own rules, members/personal.ts). */
  z.object({ type: z.literal("notify"), urgent: z.boolean().default(false), quiet: z.boolean().optional().transform((v) => v || undefined) }),
  /**
   * The owner joined a meeting (trigger `meeting`): bring omem's bots in (`bots`: "main" or ids of
   * lark.bots; empty = none, listening as the owner only), after asking the owner on a card unless
   * `confirm` is off, or a meeting condition decides when to ask. `record` keeps the meeting
   * (transcript, chat, who came and went) as a source;
   * `spec` listens along and tells the owner when they are needed; `answer` lets a bot answer questions
   * put to it in the meeting chat (src/loops/intake/meeting-answers.ts), held by `answerFrom` (who may ask),
   * `answerMode` (a draft the owner sends, or straight in), `answerMax` (answers per meeting) and
   * `answerSpoken` (spoken questions naming the bot count too), `answerBy` (the main assistant with the
   * owner's reach, or the guest role) and `answerNames` (other words that call the bot); `proactive` lets
   * the listening agent look up what the meeting raises and hand it to the owner (`meetingKind` says what
   * kind of meeting, `proactiveMax` how many per meeting); `importShared` imports documents shared on screen;
   * `leaveWithOwner` takes the bots out when the owner leaves. How `spec` listens: `listen` is `window`
   * (a look every `listenEvery` minutes, sooner after `listenLines` new lines) or `after` (only the
   * summary once it is over); `listenPrefilter` asks the decision model first whether a stretch is worth
   * a look (the 旁听预筛 scene; a stretch it passes over is looked at again with the next one);
   * `listenRollover` is how many looks share one agent session before a new one starts with what was
   * noted so far. See src/adapters/channels/lark/lark-meetings.ts.
   */
  z.object({
    type: z.literal("meeting-bot"),
    bots: z.array(z.string()).max(8).default(["main"]),
    confirm: z.union([z.boolean(), conditionSchema.refine(isMeetingCondition, "确认条件至少写一项，且只能用会议字段")]).default(true),
    record: z.boolean().default(true),
    spec: z.string().default(""),
    space: z.string().transform(v => v || undefined).optional(),
    task: z.string().default(""),
    answer: z.boolean().default(false),
    answerFrom: z.enum(["all", "owner"]).default("all"),
    answerMode: z.enum(["draft", "auto"]).default("draft"),
    answerMax: z.number().int().min(1).max(30).default(5),
    answerSpoken: z.boolean().default(false),
    answerBy: z.enum(["assistant", "guest"]).default("assistant"),
    answerNames: z.array(z.string().trim().min(2).max(20)).max(5).default([]),
    proactive: z.boolean().default(false),
    proactiveMax: z.number().int().min(1).max(20).default(5),
    meetingKind: z.enum(["auto", "problem", "review", "other"]).default("auto"),
    importShared: z.boolean().default(true),
    leaveWithOwner: z.boolean().default(true),
    /** Tell the owner when a bot could not get in (AI Summary off, no permission); off: only the rule's run log says so. Absent: on. */
    notifyJoinFail: z.boolean().optional(),
    listen: z.enum(["window", "after"]).default("window"),
    listenEvery: z.number().int().min(1).max(60).default(5),
    listenLines: z.number().int().min(10).max(500).default(60),
    listenPrefilter: z.boolean().default(true),
    listenRollover: z.number().int().min(2).max(50).default(8),
  }),
  /** Only in temporary rules an agent sets (agents/wakes.ts): wake a conversation's agent or a profile. */
  z.object({ type: z.literal("wake"), note: z.string(), target: z.object({ conversationId: z.string().optional(), spec: z.string().optional(), resumeRunId: z.string().optional() }) }),
  /** The actions after this one run this many minutes later (rules/actions.ts continueActions). */
  z.object({ type: z.literal("delay"), minutes: z.number().int().min(1).max(7 * 1440) }),
  /**
   * The model looks at the event (and what the earlier actions did) and answers `question` yes or no;
   * on no, the actions after it do not run. A gate in the middle of a rule, where conditions cannot say it.
   */
  z.object({ type: z.literal("check"), question: z.string().trim().min(1).max(2000) }),
  /**
   * A script the owner wrote, run on this machine (rules/script.ts) with the event as JSON (stdin and
   * OMEM_EVENT), never pasted into the code. `approval` asks someone on a card first: the owner, a
   * named person (name, email or user id), or one the model picks from the event by `hint`
   * (“文档的所有者”). Only the owner can save a rule with a script.
   */
  /**
   * Run a saved probe (rules/probes.ts) on the event, now: what it prints goes to the actions after it
   * (an agent's task, a check, the body of a notification or a forward). No match, it is skipped.
   */
  z.object({ type: z.literal("probe"), name: z.string().trim().min(1).max(40) }),
  z.object({
    type: z.literal("script"),
    runtime: z.enum(["node", "python", "bash"]),
    code: z.string().min(1).max(100_000),
    timeoutSec: z.number().int().min(1).max(COMMAND_TIMEOUT_SEC).default(60),
    approval: z
      .object({ by: z.enum(["none", "owner", "person", "ai"]).default("owner"), person: z.string().trim().max(200).optional(), hint: z.string().trim().max(1000).optional() })
      .default({ by: "owner" }),
  }),
]);
export type RuleAction = z.infer<typeof actionSchema>;

export const ruleInputSchema = z.object({
  spaceId: z.string().transform(v => v || undefined).optional(),
  conversationId: z.string().transform(v => v || undefined).optional(),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(2000),
  enabled: z.boolean().default(false),
  trigger: z.object({
    event: z.enum(["message", "chat-new", "member-added", "schedule", "meeting", "doc", "object", "omem"]).default("message"),
    /** Documents a `doc` rule watches (links): omem subscribes to their changes as the bot. */
    docs: z.array(z.string().trim().min(1).max(500)).max(200).optional(),
    /** An `object` rule: which kind of plugin object (its full name, `github:pull-request`); left out, any. */
    objectKind: z.string().trim().min(3).max(80).optional(),
    /** …and which new states it is about (the kind's status ids); left out or empty, any. */
    objectStatuses: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    /** …and which changes: its status (`status`, the default), a new revision with the status unchanged (`updated`), or an object read for the first time (`new`: a ticket that just came in). */
    objectChanges: z.array(z.enum(["status", "updated", "new"])).min(1).max(3).optional(),
    /** An `omem` rule: which of omem's own events (OMEM_TYPES); at least one. */
    omemTypes: z.array(z.enum(OMEM_TYPES)).max(OMEM_TYPES.length).optional(),
    /**
     * A `meeting` rule: which meetings it looks at. `joined` the owner joined one (the default); `group`
     * someone started one in a group one of omem's bots is in (the owner may not be in it); `both`.
     */
    meetingFrom: z.enum(["joined", "group", "both"]).optional(),
    /** For those of `docs` the bot cannot subscribe to: how often to check them instead (lark-doc-events.ts pollRuleDocs). */
    pollMinutes: z.number().int().min(5).max(1440).optional(),
    once: z.enum(["event", "chat"]).default("event"),
    cron: z.string().optional(),
    /** Wait this long after a match before acting (no one responded in time → act). */
    waitMinutes: z.number().int().min(0).max(1440).default(0),
    /**
     * Checked when it is time to act: owner-engaged — the owner is already in this discussion (spoke
     * in the topic, or in the chat around it); answered — someone already replied. Either skips.
     */
    unless: z.array(z.enum(["owner-engaged", "answered"])).default([]),
    /**
     * Check every minute (fast.ts) instead of waiting for the capture (every 10 minutes or so): the
     * owner's searches for group messages that @ them and for private-chat messages. Message rules only.
     */
    fast: z.boolean().optional(),
  }).default({ event: "message", once: "event", waitMinutes: 0, unless: [] }),
  conditions: conditionSchema.nullable().default(null),
  judge: z.enum(["code", "ai", "code+ai"]).default("code"),
  /**
   * What answers the model checks (`judge` ai / code+ai, and `check` actions): decision — the decision
   * model when one is configured (settings → AI → 决策), else the general model; general — always the
   * general model (it reads the rule and discussion in full and gives a reason).
   */
  judgeWith: z.enum(["decision", "general"]).default("decision"),
  actions: z.array(actionSchema).min(1).max(8),
});
export type RuleInput = z.input<typeof ruleInputSchema>;
/** A rule an agent set to be woken by an event: gone after it fires once (when `once`) or expires. */
export type Temporary = { expiresAt: string; once: boolean; setBy: { runId: string | null; agent: string; userId?: string }; setAt: string; watch: string };
/** `userId`: whose own rule it is (members/personal.ts); absent, a shared one. */
export type Rule = z.infer<typeof ruleInputSchema> & { id: string; userId?: string; origin?: { plugin: string; name: string; file: string } | { kind: "situation"; contextId: string; name: string; manual?: boolean; plugin?: never; file?: never } | null; createdAt: string; updatedAt: string; createdBy: string; hits: number; lastFiredAt: string | null; temporary: Temporary | null };

/** What a rule sees of an event, including its own non-channel triggers and action context. */
export type RuleEvent = Omit<ChannelEvent, "kind" | "via"> & {
  kind: ChannelEvent["kind"] | "schedule" | "object" | "omem";
  via: ChannelEvent["via"] | "schedule" | "object" | "omem";
  /**
   * A plugin object linked to items changed state (src/loops/flows/plugins/objects.ts): only the items in
   * spaces the rules' owner can read; `space` is the first one's, where an agent reads.
   */
  object?: { id: string; kind: string; label: string; title: string; change?: "status" | "updated" | "new"; note?: string; from: string; fromLabel: string; to: string; toLabel: string; link: string; items: { id: string; title: string; space: string }[]; space: string };
  /** Something that happened inside omem (src/loops/rules/omem-events.ts). */
  omem?: OmemFacts;
  /** The message a “wait for a message” step got (fast.ts); the actions after it use it as what to pass on. */
  awaited?: { chatId: string; chatName: string; id: string; text: string; sender: string; at: string };
  /** 访客的这条消息想让助手做什么不该做的（context/sources/guard.ts）；空串是查过、没有。 */
  outsideNote?: string;
};
