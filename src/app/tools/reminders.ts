import { beneficiaryFor } from "../../kernel/identity/run-subjects.ts";
import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import { readAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { HttpError, truncate, now, localStamp } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";
import { one } from "../../core/db.ts";
import { def, moduleDef } from "../../kernel/tools/registry.ts";
import { canReadRun } from "../../kernel/identity/permissions.ts";
import { inScope } from "../../kernel/tools/scope.ts";

async function wakeOrigin(ctx: ToolContext, agent?: string): Promise<Pick<import("../../loops/supervise/wakes.ts").WakeInput, "target" | "setBy">> {
  const input = (ctx.runId ? getRun(ctx.app, ctx.runId).input : {}) as { conversationId?: string; threadId?: string; spec?: string };
  const conversationId = input.conversationId ?? input.threadId;
  const setBy = { runId: ctx.runId, agent: input.spec ?? "助理", userId: beneficiaryFor(ctx) };
  if (agent) {
    const spec = readAgentSpec(ctx.app, agent);
    if (spec.status !== "active") throw new HttpError(400, `档案 ${agent} 是草稿`);
    // Waking itself outside a conversation continues its own session.
    return { target: { spec: spec.name, ...(conversationId ? { conversationId } : {}), ...(spec.name === input.spec && !conversationId && ctx.runId ? { resumeRunId: ctx.runId } : {}) }, setBy };
  }
  if (conversationId) return { target: { conversationId }, setBy };
  if (input.spec && ctx.runId) return { target: { spec: input.spec, resumeRunId: ctx.runId }, setBy };
  throw new HttpError(400, "这次运行不在会话里：用 agent 指定唤醒哪个 Agent 档案");
}

const wakeOnMessage = z.object({
  chat_id: z.string().describe("群或会话的 chat_id（oc_…）"),
  contains: z.string().optional().describe("消息包含的文字"),
  from: z.string().optional().describe("发送人名字包含"),
  mentions_owner: z.boolean().optional().describe("@了本人"),
  include_bots: z.boolean().optional().describe("机器人发的消息也算（默认不算）"),
  expires: z.string().optional().describe("多久后失效：12h、3d，默认 24h，最长 7 天"),
  once: z.boolean().optional().describe("默认 true：触发一次就删除"),
});

/** A wake on a message is a temporary rule (rules page, “临时”): deleted when it fires (unless `once: false`) or expires. */
async function wakeOnMessageRule(ctx: ToolContext, note: string, agent: string | undefined, m: z.infer<typeof wakeOnMessage>) {
  if (beneficiaryFor(ctx) !== OWNER) throw new HttpError(403, "只有本人的助理和 Agent 能设消息唤醒");
  if (!m.contains && !m.from && !m.mentions_owner) throw new HttpError(400, "至少给一个条件：contains、from 或 mentions_owner");
  const { checkPending, wakeTime } = await import("../../loops/supervise/wakes.ts");
  const { saveRule } = await import("../../loops/rules/store.ts");
  const { describe: describeCondition } = await import("../../loops/rules/conditions.ts");
  const expiresAt = wakeTime(m.expires ?? "24h");
  const { target, setBy } = await wakeOrigin(ctx, agent);
  checkPending(ctx.app, target, setBy);
  type Cond = import("../../loops/rules/types.ts").Condition;
  const conds: Cond[] = [{ field: "chat.id", op: "equals", value: m.chat_id }];
  if (m.contains) conds.push({ field: "message.text", op: "contains", value: m.contains });
  if (m.from) conds.push({ field: "sender.name", op: "contains", value: m.from });
  if (m.mentions_owner) conds.push({ field: "message.mentionsOwner", op: "is", value: true });
  if (!m.include_bots) conds.push({ not: { field: "sender.kind", op: "equals", value: "bot" } });
  const conditions: Cond = { all: conds };
  const chatName = one<{ name: string }>(ctx.app.db, "select name from lark_cursors where chat_id = ?", m.chat_id)?.name;
  const watch = `${chatName ? `「${chatName}」` : m.chat_id}：${describeCondition({ all: conds.slice(1) })}`;
  const rule = saveRule(
    ctx.app,
    {
      name: truncate(`临时：${note.replace(/\s+/g, " ")}`, 60),
      description: note,
      enabled: true,
      trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] },
      conditions,
      judge: "code",
      actions: [{ type: "wake", note: note, target }],
      temporary: { expiresAt, once: m.once ?? true, setBy, setAt: now(), watch },
    },
    "agent",
  );
  return `已设消息唤醒 ${rule.id}（${watch}），${expiresAt} 前有效${m.once === false ? "，每条符合的消息都会唤醒" : "，触发一次后删除"}。不需要了用 cancel_wake 取消。`;
}

export function registerWakeTools() {
  def({
    name: "wake",
    description:
      "之后再唤醒自己（或另一个 Agent 档案）接着做，三选一：after 过一段时间；on_run_end 某一次编码轮次结束（包括失败、取消）时；on_message 某个飞书群或会话里出现符合条件的新消息时，条件至少给一个：contains、from、mentions_owner，会建一条临时规则，默认触发一次就删除、24 小时后失效。" +
      "唤醒时你所在的会话会开新一轮（接着你的会话），备注作为这一轮的任务；没东西要说时调用 stay_quiet，本人不会收到消息。agent 填档案名时改为唤醒那个 Agent，备注就是交给它的任务，结果发回本会话。只用于你自己的后续工作，消息唤醒只在本人交代的事需要等外部消息时用；提醒本人的事用事项的 remind_at。每个会话最多 5 个待触发的唤醒，最远 7 天。不需要了用 cancel_wake 取消。",
    write: true,
    schema: z.object({
      note: z.string().describe("醒来后要做什么：查看什么、依据什么判断、接下来怎么办；写清楚，醒来时你可能已经不记得细节"),
      after: z.string().optional().describe("多久以后：20m、2h、1d，或带时区的 ISO 时间"),
      on_message: wakeOnMessage.optional().describe("出现符合条件的消息时唤醒"),
      on_run_end: z.object({ run_id: z.string().min(1), purpose: z.string().trim().min(1).max(250).optional() }).optional().describe("等这个具体编码轮次结束；同会话同轮次同 purpose 合并，不填 purpose 用备注去重"),
      agent: z.string().optional().describe("唤醒另一个 Agent 档案（默认唤醒自己）"),
      skip_if_owner_replies: z.boolean().optional().describe("after 用：这期间本人在会话里说过话就不唤醒（如“半小时没回就跟进”）"),
    }),
    handler: async (ctx, a) => {
      if ([a.after, a.on_message, a.on_run_end].filter(Boolean).length !== 1) throw new HttpError(400, "after、on_message、on_run_end 三选一");
      const conversation = ctx.runId && getRun(ctx.app, ctx.runId).input.conversationId;
      const instance = typeof conversation === "string" && (await import("../../loops/situations/instances.ts")).instanceOfThread(ctx.app, conversation);
      if (instance && (a.agent || a.on_message || a.on_run_end || instance.status !== "active" || instance.closingRun)) throw new HttpError(409, "持续跟进只能在窗口内唤醒本会话复查");
      if (a.on_message) return wakeOnMessageRule(ctx, a.note, a.agent, a.on_message);
      const { scheduleWake, wakeTime, scheduleRoundWake } = await import("../../loops/supervise/wakes.ts");
      if (a.on_run_end) {
        const id = a.on_run_end.run_id;
        if (!canReadRun(ctx.app, beneficiaryFor(ctx), id)) throw new HttpError(404, "没有可读的这个编码轮次");
        const code = getRun(ctx.app, id);
        for (const space of [code.spaceId, ...((code.input.repos as string[] | undefined) ?? [])]) if (space) inScope(ctx, space, "运行");
        const { target, setBy } = await wakeOrigin(ctx, a.agent);
        const r = scheduleRoundWake(ctx.app, { target, setBy, note: a.note }, id, a.on_run_end.purpose);
        return r.existing ? `已经设过同目的的唤醒 ${r.id}，不会重复唤醒。` : `已设唤醒 ${r.id}：编码轮次 ${id} 结束后唤醒。`;
      }
      const at = wakeTime(a.after!);
      if (instance && at >= instance.windowUntil) throw new HttpError(400, "复查时间超出这一次跟进的窗口，先用 update_situation 延长窗口");
      const { target, setBy } = await wakeOrigin(ctx, a.agent);
      const r = scheduleWake(ctx.app, { at, note: a.note, target, setBy, skipIfOwnerSpoke: a.skip_if_owner_replies });
      return `已设唤醒 ${r.id}：${at}${target.spec && !target.resumeRunId ? `唤醒 ${target.spec}` : "唤醒你"}。不需要了用 cancel_wake 取消。`;
    },
  });

  moduleDef("intake")({
    name: "track_problem",
    description:
      "关注的处理和“有人找你”的处理用：看完一个群或话题里有人求助的问题后，记下它现在的状态，给你自己之后接着跟用（一个群或话题一条，再记就是更新）。" +
      "state：open 还在查；waiting 在等别人处理、等对方回话或补材料（写 awaiting）；blocked 要本人拍板才能往下走；closed 有了有效结论（写 conclusion：结论和依据，对方照做就能解决），或者不用管了（写为什么）。" +
      "没结的要写 done_when（怎样算完，如“值班同学清理完，再查员工列表里没有这条关系”）。之后这里有新消息时，会带着这个状态判断有没有新信息，再交给你；到 recheck_after（30m、2h、1d）还没动静也会叫你回查一次。",
    write: true,
    schema: z.object({
      chat_id: z.string().optional().describe("问题所在的群；有人找你的处理、只有一个群的关注可以不填"),
      topic_id: z.string().optional().describe("问题在某个话题里时填话题 id；整个群就是一件事（如一个工单群）不填"),
      title: z.string().describe("一句话：谁遇到了什么问题"),
      state: z.enum(["open", "waiting", "blocked", "closed"]),
      known: z.string().optional().describe("已经查清的：现象、原因、排除了什么，带依据"),
      awaiting: z.string().optional().describe("waiting：在等谁、等什么"),
      done_when: z.string().optional().describe("没结的：怎样算这件事完了"),
      conclusion: z.string().optional().describe("closed：结论和依据"),
      recheck_after: z.string().optional().describe("多久以后没动静也回查一次：30m、2h、1d，最多 7 天"),
    }),
    handler: async (ctx, a) => (await import("../../loops/intake/listen-problems.ts")).trackProblem(ctx.app, ctx.runId, a),
  });

  def({
    name: "cancel_wake",
    description: "取消一个还没触发的唤醒（wake 设的，定时或等消息）。不传 id 时列出当前会话（或你这个档案）待触发的唤醒。",
    write: true,
    schema: z.object({ id: z.string().optional() }),
    handler: async (ctx, a) => {
      const { cancelWake, pendingWakes } = await import("../../loops/supervise/wakes.ts");
      if (a.id) {
        await cancelWake(ctx.app, a.id, beneficiaryFor(ctx));
        return `已取消 ${a.id}`;
      }
      const input = (ctx.runId ? getRun(ctx.app, ctx.runId).input : {}) as { conversationId?: string; threadId?: string; spec?: string };
      const conversationId = input.conversationId ?? input.threadId;
      const list = pendingWakes(ctx.app, { userId: beneficiaryFor(ctx), ...(conversationId ? { conversationId } : { spec: input.spec }) });
      return list.length ? list.map((w) => `- ${w.id} [${w.kind === "timed" ? "定时" : "消息"}] ${w.detail}${w.expiresAt ? `（${localStamp(w.expiresAt, ctx.app.config.timezone)} 失效）` : ""}：${truncate(w.note, 120)}`).join("\n") : "没有待触发的唤醒";
    },
  });
}
