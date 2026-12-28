import { seqEvery, seqFilter, seqMap } from "../../../core/seq.ts";
import { RULES_MODULE } from "../module/activation.ts";
import { z } from "zod";
import { def as coreDef, moduleDef } from "../../../kernel/tools/registry.ts";
import { space, canRead, writeSpace } from "../../../kernel/tools/scope.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { ruleAccess, sharedRuleGrant } from "../members/access.ts";
import { deleteOwnRule, ownContexts, ownRule, ownRuleInput, ownRules, saveOwnRule } from "../members/personal.ts";
import { beneficiaryFor, readersFor } from "../../../kernel/identity/run-subjects.ts";
import { ruleScope, ruleSummary } from "../visibility.ts";
import { currentChatIn } from "../conditions.ts";
import { runLarkChat, taskInput } from "../../../kernel/tools/turn.ts";
import { findSpace, listSpaces } from "../../../core/spaces.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { HttpError } from "../../../core/util.ts";
import { runUser, getRun, addRunEvent } from "../../../kernel/agent/run/runs.ts";

const def = moduleDef(RULES_MODULE);

export function registerListRulesTool() {
  def({
    name: "personal_rules",
    description: "管理当前成员自己的规则：他看得到的群消息、文档、对象、事项、指标和自己的运行有了动静，或到了时间，就通知他、交给助手或他的关注。结果只给他，不用别人确认，不影响共享规则。先 list 看有哪些、能不能用 AI。新建或修改可以给完整的 rule，也可以只给 description（一句话，由模型写成规则，要有“自己的规则里用 AI”）；try 拿最近的群消息试一条，什么都不发。结构和限制见 skills 的 references/owner.md。",
    write: true,
    schema: z.object({
      action: z.enum(["list", "create", "update", "delete", "try"]),
      id: z.string().optional().describe("update、delete 必填；try 填了就试已有的这条"),
      description: z.string().trim().min(1).max(2000).optional().describe("他的原话，一句话说清什么时候做什么"),
      rule: z.record(z.string(), z.unknown()).optional().describe("完整结构 {name, trigger, conditions, judge, actions}，和 save_rule 的 rule 同一套"),
      enabled: z.boolean().optional().describe("要不要启用；只改这一项时不用给 rule 和 description。新建默认启用"),
    }).strict(),
    handler: async (ctx, a) => {
      const actor = ctx.userId;
      if (beneficiaryFor(ctx) !== actor) throw new HttpError(403, "不能替别的成员管他自己的规则");
      if (a.action === "list") return JSON.stringify({ ...await ownRules(ctx.app, actor), contexts: (await ownContexts(ctx.app, actor)).map((c) => ({ id: c.id, name: c.name })) });
      if (a.action === "create" ? a.id : a.action !== "try" && !a.id) throw new HttpError(400, "新建时不填 id，修改或删除时必须填 id");
      // What a chat or a page says must not turn into a rule of theirs: only in a turn they are talking in.
      if (a.action !== "try" && ctx.actor === "agent" && ctx.runId && (await getRun(ctx.app, ctx.runId)).kind !== "ask") throw new HttpError(403, "只能在他自己的对话里改他的规则");
      const prev = a.id ? await ownRule(ctx.app, actor, a.id) : undefined;
      if (a.action === "delete") {
        await deleteOwnRule(ctx.app, actor, a.id!);
        return "已删除。";
      }
      let rule: Record<string, unknown> | undefined = a.rule && { ...prev, ...a.rule, description: a.description ?? a.rule.description ?? prev?.description ?? a.rule.name };
      if (!rule && a.description) {
        const d = await (await import("../members/draft.ts")).draftOwnRule(ctx.app, actor, a.description, prev);
        if (!d.rule) throw new HttpError(400, d.error!);
        rule = d.rule;
      }
      rule ??= prev;
      if (!rule) throw new HttpError(400, "给出 rule，或用 description 说一句要什么");
      if (rule.conditions) rule = { ...rule, conditions: currentChatIn(rule.conditions as never, await runLarkChat(ctx)) };
      if (a.action === "try") {
        const { testRule } = await import("../engine.ts");
        return JSON.stringify(await testRule(ctx.app, actor, await ownRuleInput(ctx.app, actor, rule), { own: true }));
      }
      return JSON.stringify(await saveOwnRule(ctx.app, actor, a.id, { ...rule, enabled: a.enabled ?? a.rule?.enabled ?? prev?.enabled ?? true }, "agent"));
    },
  });

  def({
    name: "list_rules",
    write: false,
    description: "列出任务规则：原话、条件、动作、是否启用、命中次数、所在空间。不给 space 时列当前空间和全局的；要改或挪别的空间里的规则，先用 space 找到它的 id。",
    schema: z.object({ space: z.string().optional().describe("只列这个空间的规则（空间 id）；写 all 列这次能读的所有空间的规则") }),
    handler: async (ctx, a) => {
      const { listRules } = await import("../store.ts");
      const { describe } = await import("../conditions.ts");
      // Which spaces' rules: this conversation's (and global ones), one named space, or every space this run reads.
      const one = a.space && a.space !== "all" ? await space(ctx, a.space) : null;
      const inScope = async (r: { spaceId?: string }) => (a.space === "all" ? !r.spaceId || await canRead(ctx, r.spaceId) : one ? r.spaceId === one : !r.spaceId || r.spaceId === ctx.spaceId);
      // 空间交集还不够。只获准看空间规则的人不能看全局规则，查看摘要也不等于能读条件和动作参数。
      const readers = await seqMap(readersFor(ctx), async id => ({ id, allowed: await ruleScope(ctx.app, id, ctx.spaces) }));
      const rules = [];
      for (const rule of await listRules(ctx.app)) {
        if (!await inScope(rule)) continue;
        const access = await seqMap(readers, r => ruleAccess(ctx.app, r.id, rule, r.allowed));
        if (access.every(a => a.view)) rules.push({ rule, canEdit: access.every(a => a.edit), detail: access.every(a => a.detail) });
      }
      const full = rules.length ? rules.every(r => r.detail) : await seqEvery(readers, r => can(ctx.app, r.id, "rules.edit"));
      if (!full) return JSON.stringify(rules.map(({ rule, canEdit }) => ({ ...(canEdit ? rule : ruleSummary(rule)), canEdit })));
      const where = async (id?: string) => (id ? `空间 ${(await findSpace(ctx.app, id))?.name ?? id}（${id}）` : "全局");
      return rules.length
        ? (await seqMap(rules, async ({ rule: r }) => `- ${r.id} ${r.enabled ? "" : "（未启用）"}「${r.name}」${r.origin && "kind" in r.origin ? "（持续跟进的规则，用 save_situation 改）" : ""}：${r.description}\n  ${await where(r.spaceId)} · 触发 ${r.trigger.event}${r.trigger.once === "chat" ? "（每群一次）" : ""} · 条件 ${describe(r.conditions)} · 判断 ${r.judge} · 动作 ${r.actions.map((a) => a.type + ("spec" in a ? `:${a.spec}` : "")).join("、")} · 命中 ${r.hits} 次`)).join("\n")
        : "还没有规则。";
    },
  });
}

/**
 * A space a rule may be put in (or taken out of): readable and writable in this run, and its person may
 * change rules there (rules.edit). Refused with the spaces that would do, or where to get the permission.
 */
export async function ruleSpace(ctx: ToolContext, requested: string) {
  try {
    const scoped = !await can(ctx.app, ctx.userId, "rules.edit");
    if (scoped && !await sharedRuleGrant(ctx.app, ctx.userId, requested, true)) throw new HttpError(403, "没有这个共享空间的规则编辑权");
    return await writeSpace(ctx, requested, scoped ? "rules.space.edit" : "rules.edit");
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    const who = ctx.userId;
    const ok = await seqFilter(ctx.writable ?? ctx.spaces ?? (await listSpaces(ctx.app)).map((s) => s.id), async (id) => {
      const s = await findSpace(ctx.app, id);
      return !!s && s.kind !== "worktree" && await canRead(ctx, id) && (await can(ctx.app, who, "rules.edit", id) || await sharedRuleGrant(ctx.app, who, id, true));
    });
    const names = (await seqMap(ok.slice(0, 12), async (id) => `${(await findSpace(ctx.app, id))!.name}（${id}）`)).join("、");
    const hint = ok.length
      ? `这次能放规则的空间：${names}${ok.length > 12 ? " 等" : ""}`
      : who === OWNER ? "这次运行没有能写的空间：到能写那个空间的对话里再建"
      : "你这次没有能放规则的空间：要系统主人在 设置 → 成员 给你授予“改空间规则”，并把你加进那个空间";
    throw new HttpError(e.status, `规则不能放在空间 ${requested}：${e.message}。${hint}`);
  }
}

export function registerIgnoreNotificationRuleTool() {
  coreDef({
    name: "ignore_notification_rule",
    description:
      "记录一条本人明确给出的免提醒规则（本人引用/回复某条通知说“这类不用提醒我”时用）。规则由模型在每次推送前语义判断；只静默飞书推送，应用内通知仍保留。不要拿一次性事件当通用规则。",
    write: true,
    schema: z.object({
      rule: z.string().describe("一句中文规则：哪类事情不再主动推送，写清对象、群、场景边界，30–60 字"),
      example: z.string().optional().describe("触发这条规则的原始通知标题，便于审计"),
    }),
    handler: async (ctx, a) => {
      const { addIgnoreRule } = await import("../../../kernel/asks/notify-lessons.ts");
      const r = await addIgnoreRule(ctx.app, ctx.userId, a.rule, a.example ?? "");
      return `已记录免提醒规则：${r.rule}（以后这类只留在应用内通知，不再推送）。`;
    },
  });
}

export function registerProposeProbeTool() {
  // ---- 快速通道 (docs/v2/loops/first-look.md): probes and the first look's hand-in --------------------------

  coreDef({
    name: "propose_probe", readsOwnerData: true,
    description:
      "提议把一组只读查询存成预查脚本：同一类消息每次都要先跑同样几条查询，或者要隔一阵就查同样几项（wake 的 on_script）时用。宿主把完整代码发给本人，本人点“保存”才进预查库（以本人名义），点“不要”以后不再提同名的；已有的要改代码传 replace: true。代码只读；事件 JSON 从标准输入或环境变量 OMEM_EVENT 读，正则取到的值在其中的 captures（也在 OMEM_CAPTURES），唤醒给的参数在 args（也在 OMEM_ARGS），不要把它们拼进命令。给唤醒用的输出 JSON，会变的（对象、时间窗、阈值以外的条件）做成参数，参数写进 description，以后换对象不用再提一次。",
    write: true,
    schema: z.object({
      name: z.string().describe("预查的名字，短，用文字、数字、下划线或短横线，例如 账号状态"),
      description: z.string().describe("一句话：它查什么、输出什么、要哪些参数"),
      match: z.string().optional().describe("匹配消息的正则（不区分大小写）；不匹配就跳过，捕获组（含命名组）交给脚本。不写就每条都跑"),
      runtime: z.enum(["node", "python", "bash"]),
      code: z.string().describe("完整代码，只读；从标准输入读事件 JSON。node 按 ES 模块运行：用 import，不能用 require"),
      why: z.string().describe("为什么提：哪类消息、之前每次都查了什么"),
      timeout_sec: z.number().int().optional().describe("最长秒数，默认 20，最多 120"),
      direct: z.boolean().optional().describe("输出可以不经模型原样发出（结果本身就是答案时）"),
      replace: z.boolean().optional().describe("改库里已有的同名脚本：本人保存前照旧代码跑"),
    }),
    handler: async (ctx, a) => {
      if (ctx.shadow || ctx.view || await runUser(ctx.app, ctx.runId) !== ctx.userId) throw new HttpError(403, "只能在自己的运行里提议预查");
      const { conversationOfRun } = await import("../../../kernel/asks/asks.ts");
      return (await import("../probes/probes.ts")).proposeProbe(ctx.app, { runId: ctx.runId, conversationId: ctx.runId ? await conversationOfRun(ctx.app, ctx.runId) : null }, a);
    },
  });
}

export function registerRuleExecutionTools() {
  // ---- Rule execution ------------------------------------------------------------------

  def({
    name: "report_rule_failure",
    available: async (app, userId, turn) => !!(await taskInput(app, userId, turn?.runId))?.rule,
    description: "规则任务执行失败或无法完成时报告给宿主。summary 用一两句说明失败原因和已完成的部分；宿主按本人设置发到本人私聊或规则指定群聊，避免最终回答重复发送。仅本次规则运行可用，不能自行指定收件人。",
    write: true,
    schema: z.object({ summary: z.string().min(1).max(3000) }),
    handler: async (ctx, a) => {
      if (!ctx.runId || ctx.actor !== "agent") throw new HttpError(403, "只在 omem 的规则运行里报告失败");
      if (await runUser(ctx.app, ctx.runId) !== ctx.userId) throw new HttpError(403, "只能报告本人的规则运行");
      return (await import("../failure.ts")).reportRuleFailure(ctx.app, ctx.runId, a.summary);
    },
  });

  def({
    name: "act_as",
    available: async (app, userId, turn) => {
      const rule = (await taskInput(app, userId, turn?.runId, ["agent"]))?.rule as { runAs?: string[]; runAsAnyone?: boolean } | undefined;
      return !!(rule?.runAs?.length || rule?.runAsAnyone);
    },
    description: "规则运行里换成规则列出的已同意成员（user 填 id 或名字）。插件登记的命令行用他的登录跑，飞书个人读写工具用他的连接；他的文件直接写，其他文件和任务由他批准。飞书消息仍由机器人发。user=null 换回本人，拉人进群前先换回。换不了或成员没飞书登录时，记下原因并跳过他。",
    schema: z.object({ user: z.string().min(1).max(200).nullable() }),
    handler: async (ctx, a) => {
      if (!ctx.runId || ctx.actor !== "agent") throw new HttpError(403, "只在 omem 的规则运行里换身份");
      if (await runUser(ctx.app, ctx.runId) !== ctx.userId || ctx.shadow || ctx.view) throw new HttpError(403, "只能在自己的规则运行里切换身份");
      const rule = ((await getRun(ctx.app, ctx.runId)).input as { rule?: { id: string; runAs?: string[]; runAsAnyone?: boolean; runAsFor?: "member" } }).rule;
      if (!rule?.runAs?.length && !rule?.runAsAnyone) throw new HttpError(403, "这条规则没有列“以谁的身份运行”");
      const { switchIdentity } = await import("../run-as.ts");
      const who = await switchIdentity(ctx.app, ctx.runId, rule, a.user);
      const text = who ? `现在以${await userName(ctx.app, who)}的身份做` : "换回本人的身份";
      await addRunEvent(ctx.app, ctx.runId, "status", { text, actingAs: who, forMember: !!who && rule.runAsFor === "member" });
      return `${text}。`;
    },
  });
}
