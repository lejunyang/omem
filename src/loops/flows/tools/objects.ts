import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { def, moduleDef } from "../../../kernel/tools/registry.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { inScope } from "../../../kernel/tools/scope.ts";
import { flowItem, flowActor } from "../../../context/items/tools/flow.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { claimSchema } from "../claim-schema.ts";
import { stepReportSchema } from "../../../context/items/changes/change-step-store.ts";
import { inlineStages } from "../inline.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { one } from "../../../core/db.ts";
import { ownTurn, taskTool } from "../../../kernel/tools/turn.ts";
import { held } from "../../../kernel/tools/approval.ts";
import { claimCommits } from "../commits.ts";
import { stepSchema } from "../team/step-schema.ts";

export function registerAttachObjectTool() {
  moduleDef("flows")({
    name: "attach_object", description: "把平台对象的链接挂到事项上（如合并请求）；只读取当前状态，后续宿主自动跟进。需要已启用且认识此链接的插件。", write: true,
    schema: z.object({ item: z.string(), url: z.string().trim().min(1).max(4000) }),
    handler: async (ctx, a) => {
      await flowItem(ctx, a.item, "write");
      return JSON.stringify(await (await import("../plugins/objects.ts")).attachObject(ctx.app, a.item, a.url, ctx.userId, ctx.actor));
    },
  });
}

export function registerFlowTools() {
  moduleDef("flows")({
    name: "list_flows", write: false, description: "列出流程定义的 id、名称、说明和阶段；item 给出事项 id 时同时列出适用的流程。",
    schema: z.object({ item: z.string().optional() }), handler: async (ctx, a) => {
      const readers = readersFor(ctx);
      // flowItem only accepts the caller's own item. Definitions may still be listed without it.
      if (a.item && readers.length > 1) throw new HttpError(403, "只能为自己的事项查看适用的流程");
      const item = a.item ? await flowItem(ctx, a.item, "read") : null;
      const { listFlows, flowsFor, flowVisibleIn } = await import("../definitions.ts");
      const { flowEditor } = await import("../team/access.ts");
      const editors = await seqMap(readers, user => flowEditor(ctx.app, user));
      const allowed = ctx.spaces && new Set(ctx.spaces);
      const flows = await seqFilter(listFlows(ctx.app), f => flowVisibleIn(ctx.app, f.definition, allowed));
      return JSON.stringify({ flows: flows.map((f) => ({ id: f.id, name: f.definition?.name, description: f.definition?.description, stages: f.definition?.stages.map((s) => s.name), ...(f.definition?.space ? { space: f.definition.space } : {}), ...(editors.every(mayEdit => mayEdit(f.definition)) ? {} : { editable: false }), problem: f.problem })), ...(item ? { suits: (await flowsFor(ctx.app, item, flows)).map((f) => f.id) } : {}) });
    },
  });

  moduleDef("flows")({
    name: "save_flow", description: "起草整份 YAML 流程；给本人看每段由谁做、关卡和完成要求，只有本人选择启用才保存到 library/_flows。一段可以交给某个人做：by: { person: <omem 用户 id、名字、owner 或 item-owner> }；开始前要某个人点头：gate: { person: <人> }。写的人要是能用 omem 的成员，开始流程时还要读得到那件事项。写 space: <空间 id> 就归那个空间，由那里的管理者改，不写是通用流程、需要改通用流程权限；by / gate 里写 { role: <角色编号> } 是团队跟踪设置里的角色；阶段写 tiers: [<级别编号>] 就只有那几级的事项才有这一段。",
    write: true, schema: z.object({ yaml: z.string().max(60000), why: z.string().max(600).optional().describe("复盘流程时写：凭哪几件事的哪几项要这样改") }), handler: async (ctx, a) => {
      const { parseFlowForSave, listFlows } = await import("../definitions.ts"), f = await parseFlowForSave(ctx.app, a.yaml, ctx.userId);
      const current = listFlows(ctx.app).find(row => row.id === f.id);
      const writable = ctx.writable ?? ctx.spaces;
      if (writable && [f.space, current?.definition?.space].some(id => id && !writable.includes(id)))
        throw new HttpError(403, "本次任务不能修改这个空间的流程");
      await (await import("../team/access.ts")).requireFlowEdit(ctx.app, ctx.userId, f.id, f);
      const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (r?.kind === "flow-review") return (await import("../team/template-proposal.ts")).proposeReviewed(ctx.app, { id: r.id, userId: ctx.userId, flowId: String(r.input.flowId), items: (r.input.reviews as { itemId: string }[]).map((x) => x.itemId) }, a.yaml, a.why ?? "复盘最近结束的几件事看出来的");
      const ask = await (await import("../engine.ts")).proposeFlow(ctx.app, a.yaml, flowActor(ctx));
      return ask.userId === ctx.userId ? `流程草稿等本人确认：${ask.id}` : `流程使用本机插件，已交给本机账号持有人确认：${ask.id}`;
    },
  });

  def({
    name: "claim_commits", description: "本次运行的提交确定属于哪件没结束的事项：运行结束时直接挂上去（仓库分支加进材料、时间线记一笔），不问本人也不通知。拿不准、对不上、或者只是做完的独立修复，不用这个工具，用 stay_quiet。只给 commit-claim 角色交结果。",
    available: taskTool("commit-claim", "commit-claim"),
    write: true, schema: claimSchema,
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(403, "只能在提交归属核对任务里交结果");
      await flowItem(ctx, a.item, "write");
      return JSON.stringify(await claimCommits(ctx.app, ctx.runId, a));
    },
  });
}

export function registerSubmitItemStepTool() {
  def({
    name: "submit_item_step", description: "接手轮写回只读核对的结果和依据；有本人要定的事才填 decision；要写外部系统，交可重放的工具或操作说明，不直接执行。操作说明获准后的执行轮用 execution_status 交结果。",
    write: true, schema: stepReportSchema,
    handler: async (ctx, a) => {
      if (ctx.role !== "assistant" || !ctx.runId) throw new HttpError(403, "只有接手运行能写回下一步");
      return (await import("../takeover.ts")).submitItemStep(ctx.app, ctx.runId, a, ctx.spaces);
    },
  });
}

export function registerFlowStartTool() {
  moduleDef("flows")({
    name: "flow_start", description: "传 flow：开始已有模板；或传 stages（可同时给 name）：只为该事项开始一次性流程，不存模板。两者均不传才是本人要求的下一轮。同一事项只能有一个进行中的流程。stages 里一段可以交给某个人：by: { person: <id、名字或 item-owner> }，到了就发卡片给他、等他说做完；gate: { person: <人> } 是开始前由他点头。点到的人读不到这件事项时整份流程开始不了。",
    write: true, schema: z.object({ item: z.string(), flow: z.string().trim().min(1).optional(), name: z.string().trim().min(1).max(200).optional(), stages: inlineStages.optional() }), handler: async (ctx, a) => {
      await flowItem(ctx, a.item, "flow");
      const engine = await import("../engine.ts");
      if (a.flow && a.stages || a.name && !a.stages) throw new HttpError(400, "模板与一次性清单二选一；name 只和 stages 一起用");
      const start = a.stages ? { stages: a.stages, name: a.name } : a.flow;
      return JSON.stringify(start ? await engine.startFlow(ctx.app, a.item, start, flowActor(ctx), ctx.spaces) : await engine.startRound(ctx.app, a.item, flowActor(ctx)));
    },
  });
}

export function registerChangeFlowStepTool() {
  moduleDef("flows")({
    name: "change_flow_steps", description: "提出改一件在走流程的事项自己的步骤，一次一处：add 在某一段后面加一段，remove 去掉没开始的一段，by 换承担人，gate 改开始前问谁。只改这一件，不改流程模板；先发确认卡给事项主人，点头才改。做完的阶段不能去掉，用 stage_reopen 重开；标了 fixed 的阶段只有空间管理者能去掉。",
    write: true, schema: z.object({ item: z.string(), change: stepSchema }),
    handler: async (ctx, a) => {
      const item = await flowItem(ctx, a.item, "flow");
      const { changeStep, checkStep, stepWords } = await import("../team/steps.ts"), { running } = await import("../engine/state.ts");
      const f = await running(ctx.app, item.id);
      await checkStep(ctx.app, item, f, a.change, ctx.userId);
      if (ctx.approved || ctx.actor === "user") return JSON.stringify(await changeStep(ctx.app, item.id, a.change, ctx.userId, ctx.runId ?? undefined));
      const r = await held(ctx, "change_flow_steps", a, `要改「${item.title}」的步骤吗？只改这一件，不改流程「${f.definition.name}」。\n\n${await stepWords(ctx.app, item, f, a.change)}`);
      if (r.isError) throw new HttpError(403, r.text);
      return r.text;
    },
  });
}

export function registerReadFlowObjectTool() {
  moduleDef("flows")({
    name: "read_flow_object", description: "核对进展时重读这件事项已挂对象的真实状态（只读平台）；读不到就返回原因，不把缓存说成现状。object 填 object:<id>。",
    write: true, schema: z.object({ item: z.string(), object: z.string() }),
    handler: async (ctx, a) => {
      if (ctx.role !== "flow-reconcile" || !ctx.runId) throw new HttpError(403, "只有核对流程进展的运行可以重读对象");
      await flowItem(ctx, a.item, "flow");
      return JSON.stringify(await (await import("../reconcile.ts")).readReconcileObject(ctx.app, await getRun(ctx.app, ctx.runId), a.item, a.object));
    },
  });
}

export function registerReadFlowReviewsTool() {
  moduleDef("flows")({
    name: "read_flow_reviews", write: false, description: "读已经结束的流程的回顾（宿主按记录算的：各段做了多久、等本人多久、卡住的原因、返工、跳过、关卡是不是每次直接同意、怎么结束的），新的在前。flow 给流程定义 id，item 给事项 id，都可以不给。",
    schema: z.object({ flow: z.string().optional(), item: z.string().optional(), limit: z.number().int().min(1).max(20).optional() }), handler: async (ctx, a) => {
      const { listReviews } = await import("../review.ts");
      // listReviews returns only the caller's own reviews, so two distinct readers share none.
      const reviews = readersFor(ctx).length > 1 ? [] : await listReviews(ctx.app, { userId: ctx.userId, spaces: ctx.spaces, flowId: a.flow, itemId: a.item, limit: a.limit ?? 10 });
      return JSON.stringify({ reviews, ...(reviews.length ? {} : { note: "没有可读的流程回顾：流程结束时才会有" }) });
    },
  });
}

export function registerAskMemberProgressTool() {
  def({
    name: "ask_member_progress", readsOwnerData: true,
    description:
      "替本人向一位成员要本人一条工作线或一件事项的进展：item_id、问谁（member：omem 用户的 id 或名字；不填时问这件事流程里现在交给别人的那一段的承担人，只有一个人时才行）、问什么（一两句）。宿主先核对对方读得到这件事（观察者不能问），给对方建一条提问：出现在 ta 的“等我的”里，ta 绑定了飞书时由 omem 的机器人私聊发卡；同一件事对同一个人还有没答的就改那一条，不另建。" +
      "ta 回答后，原话记成这件事的一条变化，并在不急的通知里告诉本人；ta 选“现在说不了”的，几天内不再问 ta 同一件事。默认先给本人一张确认（问谁、问什么），本人点了才发；本人这一轮亲口让你去问的直接发。只在本人要知道进展、而进展在别人手里时用，不要替本人催人。",
    write: true,
    schema: z.object({
      item_id: z.string().describe("本人的工作线或事项 id"),
      member: z.string().trim().min(1).max(100).optional().describe("问谁：omem 用户的 id 或名字。不填就问这件事流程里当前阶段的承担人"),
      question: z.string().trim().min(2).max(300).describe("问什么，一两句，直接对 ta 说（用“你”，不要写“替本人”“本人”），写清要知道的那一点，不要写成催促"),
    }),
    handler: async (ctx, a) => {
      const m = await import("../../../context/items/members/member-progress.ts");
      const { item, member } = await m.checkProgressAsk(ctx.app, a.item_id, async target => {
        await inScope(ctx, target.spaceId, "进展提问", "items.progress.ask");
        if (a.member) return a.member;
        // Nobody named: whoever the item's flow waits on now, when that is one person.
        const holders = await (await import("../people.ts")).stageHolders(ctx.app, a.item_id);
        if (holders.length !== 1) throw new HttpError(400, holders.length ? `这件事的流程现在同时等 ${holders.map((h) => h.name).join("、")}：用 member 写问谁` : "这件事的流程里现在没有交给别人的阶段：用 member 写问谁");
        return holders[0].id;
      }, ctx.userId);
      const since = await m.unableSince(ctx.app, item.id, member.id);
      if (since) return `${member.name} 在 ${since.slice(0, 10)} 说了现在说不了，${m.PROGRESS_COOLDOWN_MS / 86_400_000} 天内不再问 ta 这件事。告诉本人这一点，不要换个说法再问。`;
      const snapshot = async (target: typeof item) => {
        const { itemStages } = await import("../store.ts");
        const stages = (await itemStages(ctx.app, target.id)).filter(s => s.assignee === member.id)
          .map(s => [s.id, s.round, s.control.assignment, s.state, s.askId]).sort();
        return sha256(JSON.stringify([target.id, target.spaceId, target.userId, target.title, target.updatedAt, member.id, stages]));
      };
      const approvalTarget = await snapshot(item);
      const normalized = { item_id: item.id, member: member.id, question: a.question.trim() };
      const direct = ctx.actor === "user" || ctx.approved || (!!ctx.runId && await ownTurn(ctx));
      if (!direct) {
        const { why } = await m.progressAvailability(ctx.app, item, member.id, ctx.userId);
        if (why) return "未重复提问。" + why;
        const pending = await one<{ id: string }>(ctx.app.db, "select id from asks where user_id = ? and tool = 'ask_member_progress' and status = 'pending' and args = ? order by created_at desc limit 1", ctx.userId, JSON.stringify(normalized));
        if (pending) return `同样的提问正在等本人确认（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
        const r = await held({ ...ctx, approvalTarget }, "ask_member_progress", normalized, `要替你问 ${member.name}「${item.title}」的进展吗？\n\n${a.question.trim()}\n\n确认后发给 ta（ta 的待处理清单；绑定了飞书时机器人私聊发卡）。`);
        if (r.isError) throw new HttpError(403, r.text);
        return r.text;
      }
      const r = await m.askMemberProgress(ctx.app, { itemId: item.id, member: member.id, question: a.question, runId: ctx.runId, by: ctx.userId,
        verify: async current => {
          if (ctx.approved && ctx.approvalTarget !== approvalTarget || await snapshot(current) !== approvalTarget)
            throw new HttpError(409, "阶段指派或事项已变，请核对最新进展后再问");
        },
      });
      return `${r.updated ? "已改了还没答的那条提问" : "已去问"} ${r.member.name}（${r.askId}）：「${r.item.title}」。ta 回答后会记成这件事的一条变化并告诉本人；在回复里告诉本人你去问了谁、问了什么，不要等 ta 回答。`;
    },
  });
}
