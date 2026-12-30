import { operations } from "../../kernel/asks/actions/schema.ts";
import { prepareCard, checkPlans } from "../../kernel/asks/actions/plan.ts";
import { seqMap } from "../../core/seq.ts";
import { z } from "zod";
import { def } from "../../kernel/tools/registry.ts";
import { refs } from "../../kernel/tools/refs.ts";
import { beneficiaryFor } from "../../kernel/identity/run-subjects.ts";
import { OWNER } from "../../core/users.ts";
import { requireItem } from "../../context/items/access.ts";
import { inScope } from "../../kernel/tools/scope.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { addItemEvent, itemEvents, type ItemEvent } from "../../context/items/store.ts";
import { validateItemRefs } from "../../context/items/work/evidence.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import { requireReply } from "../../kernel/runs/reply-tools.ts";
import { isBackgroundNotification } from "../../loops/chat/awareness.ts";
import { mayStayQuiet } from "../../loops/chat/quiet.ts";
import { noteBatchAction } from "../../loops/intake/watch-trial.ts";
import { stageNotice, withoutBareIds, keepFlowCard } from "../../loops/flows/stages/notice.ts";
import { nameIds, notify, type NotifyOption } from "../../kernel/asks/notify.ts";
import { one } from "../../core/db.ts";
import { notOwnersBusiness } from "../../kernel/tools/turn.ts";

export function registerNotifyTool() {
  def({
    name: "notify",
    description: "通知本人（站内 + 已绑定的机器人；为成员做的规则里 act_as 换成成员后，发给这位成员）。只用于需要本人知道或决定的变化，不要发送“无变化”。标题和正文是写给人看的：提到事项、规则、关注、运行时写它的名字，不写 id；要能点开就写成 `[名字](#/items/<id>)` 这样带名字的链接。",
    write: true,
    // 紧急的不拦：晚几秒也不行。
    writes: { output: "notify", kind: "message", label: "通知", own: true, text: a => a.urgency === "urgent" ? "" : `# ${a.title}\n\n${a.body}`, target: a => a.entity_id ?? "" },
    schema: z.object({
      title: z.string(),
      body: z.string(),
      link: z.string().optional(),
      entity: z.enum(["item"]).optional().describe("通知关联的实体类型"),
      entity_id: z.string().optional().describe("关联事项 id"),
      source_refs: refs.describe("仅本次变化的来源；不传时兼容读取该事项最近事件，绝不读取全部历史来源"),
      event_id: z.number().int().positive().optional(),
      need: z.enum(["decide", "act", "result", "fyi"]).optional().describe("这条通知要本人做什么，宿主据此决定推不推：decide 只有本人能定（拍板、审批），推送卡片、选项是按钮；act 只有本人能亲自做（到场、当面答复、只有他有的权限），推送卡片；result 你替他办完了一件事，告诉结果，进固定时点的汇总、不单独推；fyi 只是让他知道（进展、状态变化、某人说了什么），不推送，记到事项时间线和网页通知列表。整理、巡检等后台角色发事项通知必须写"),
      ask: z.string().optional().describe("decide / act 必填：一句话，本人要做什么（“周三上线要你点头”）"),
      did: z.string().optional().describe("后台发 decide / act / result 必填：你已经查了什么、做了什么，两三句，引用贴在对应的话后面"),
      options: z.array(z.object({
        label: z.string().describe("按钮上的字，是动作本身：“照这个回复小王”“让助手去申请权限”“先不加”，不写“已处理/忽略”"),
        operations,
        send: z.object({
          chat_id: z.string().regex(/^oc_[\w-]+$/), text: z.string().trim().min(1).max(1500), mentions: z.array(z.string().trim().min(1)).max(10).optional(),
        }).strict().optional().describe("能确定群和文案时优先用 send，不能同时写 then。source_refs 引用该群消息，text 写将原样发出的纯文本，mentions 列要 @ 的个人。宿主发卡前核实授权、群和代拉人，卡片显示完整操作，点一次就批准入群和发送。查不清时改用 then 做调查，别承诺已经能发。"),
        then: z.string().optional().describe("本人点了以后助手接着做什么（“给这批账号加回白名单，加完记到事项里”）；本人自己去办、不用助手再做的不写"),
      })).max(4).optional().describe("decide 至少一个，act 可选：本人可以按的下一步，推荐的放第一个。点了带 then 的，助手接着去做（要审批的操作照常问本人）"),
      urgency: z.enum(["normal", "urgent", "later"]).optional().describe("紧急（高优先级、已过期、点名本人且限时）才传 urgent：可在免打扰时段推送。默认 normal。later：不需要本人现在做什么的进展或结果（后台的事做完了、你替他查清的结论、一条供了解的变化），不单独推送，和别的攒到固定时点一起发；要本人处理、决定、回复的不用 later"),
      replaces: z.string().optional().describe("之前一条通知的 id（发通知时返回的 n…）：这条是它的新状态（授权已完成、等待已结束），飞书里直接改那张卡片，不另发；原通知标为已读"),
      tone: z.enum(["warning", "done"]).optional().describe("warning：要本人去做的事（授权、登录、审批），飞书卡片是橙色；done：那件事已经办好（配合 replaces 更新原卡片），卡片变绿色（更新一张 warning 卡片时不传也按 done；还在等就再传 warning）。普通通知不传"),
    }),
    handler: async (ctx, a) => {
      // A 有人找你 handling tells the owner through its hand-in (mention_result): a notify it calls all the same
      // is taken as that, so the reminder goes out once, on the handling's card (mentions.ts notifyAsResult).
      const hasOperations = a.options?.some(o => o.operations);
      if (hasOperations && ctx.runId && (await getRun(ctx.app, ctx.runId)).input.mention)
        throw new HttpError(400, "有人找你请用 mention_result 的 decide.options 交操作选项");
      const handedIn = await (await import("../../loops/mentions/mentions.ts")).notifyAsResult(ctx.app, ctx.runId, { title: a.title, body: a.body, later: a.urgency === "later" });
      if (handedIn) return handedIn;
      // In a rule working for the member it switched to (runAsFor member), that member gets it (their private chat).
      const to = beneficiaryFor(ctx);
      let events: ItemEvent[] = [];
      if (a.entity_id) {
        const item = await requireItem(ctx.app, a.entity_id, to, "write");
        await inScope(ctx, item.spaceId, "事项通知");
        if (item.userId !== to) throw new HttpError(403, "不能通知他人的事项");
        events = await itemEvents(ctx.app, item.id);
        const event = a.event_id === undefined ? events.at(-1) : events.find(e => e.id === a.event_id);
        await validateItemRefs(ctx.app, a.source_refs ?? event?.sourceRefs ?? [], to, ctx.spaces);
      } else await validateItemRefs(ctx.app, a.source_refs ?? [], to, ctx.spaces);
      if (hasOperations && !a.entity_id) {
        if (a.replaces || a.options?.some(o => o.then || o.send)) throw new HttpError(400, "普通操作提醒不混用替换、回答任务或群提醒");
        const { askOperations } = await import("../../kernel/asks/actions/options.ts");
        const ask = await askOperations(ctx, a.options!, [a.title, a.ask, a.body].filter(Boolean).join("\n\n"));
        return `已提交操作提醒（${ask.id}），本人选定的操作由宿主执行一次。`;
      }
      const from = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      // An item notice from work nobody waits on hands in what it is; the host decides whether it pings (items/notice.ts).
      const background = ctx.actor === "agent" && !!from && await isBackgroundNotification(ctx.app, from);
      const notice = a.entity_id ? await import("../../context/items/notice.ts") : null;
      const need = a.entity_id ? a.need : undefined;
      const watched = from?.kind === "ingest" && (from.input.watchItems as { itemId: string }[] | undefined)?.some(i => i.itemId === a.entity_id);
      const hasSend = a.options?.some(o => o.send || o.operations);
      if (a.options?.some(o => o.operations && (o.then || o.send))) throw new HttpError(400, "operations 不能和 send 或 then 同时填写");
      if (hasSend && (!a.entity_id || !["decide", "act"].includes(need ?? "") || !a.ask?.trim() || a.options?.some(o => o.send && o.then)))
        throw new HttpError(400, "send 和 operations 只用于事项的 decide / act 选项，写清 ask，发送选项不同时填 then");
      if (notice && ctx.actor === "agent") {
        notice.checkItemNotice({ title: a.title, body: a.body, need, ask: a.ask, did: a.did, options: a.options?.map(({ label, then }) => ({ label, then })) }, { background, structured: background && notice.STRUCTURED_KINDS.has(from!.kind) });
        // Another path already on this matter (a 有人找你 handling, a 持续跟进 round) tells the owner: this one writes it down.
        const busy = background && need !== "fyi" ? await notice.busyElsewhere(ctx.app, to, ctx.runId, a.entity_id, a.source_refs ?? []) : null;
        if (busy) throw new HttpError(409, `${busy}，由它告诉本人，这里不再提醒。你读到的新情况用 upsert_item 记到这件事项上（note，source_refs 带材料），在处理的那一路会看到；没有新情况就不用记。`);
        // 本批代巡检看的事项直接发事项通知。其余本人的事项照旧先交给“有人找你”。
        if (from?.kind === "ingest" && to === OWNER && (need === "decide" || need === "act")) {
          await notOwnersBusiness(ctx, a.source_refs ?? []);
          const handed = !watched && await (await import("../../loops/mentions/mentions.ts")).handFound(ctx.app, { refs: a.source_refs ?? [], what: a.ask ?? a.title, itemId: a.entity_id, by: ctx.runId! });
          if (handed && "run" in handed) return `没有直接提醒本人：已交给“有人找你”的处理先查清楚（运行 ${handed.run}）。它会分诊，值得的先查背景、能办的办掉，只把要本人定或做的发成一张卡片。你这边把事项和整理结果记好就行。`;
          if (handed) return `没有提醒本人：${handed.already}，由那边告诉本人。你读到的补充记到事项上即可。`;
        }
      }
      // A result goes with the day's news unless it is urgent: a finished job is not a ping of its own.
      const urgencyIn = need === "result" && a.urgency !== "urgent" ? undefined : a.urgency;
      // A flow stage's own word to the owner is the next state of the flow's card, not something to handle (loops/flows/stages/notice.ts).
      const stage = ctx.actor === "agent" && from ? await stageNotice(ctx.app, from, { entityId: a.entity_id, urgency: a.urgency, tone: a.tone, replaces: a.replaces, link: a.link, userId: to }) : null;
      const urgency = stage ? stage.urgency : urgencyIn;
      const replaces = stage ? stage.replaces : a.replaces;
      const agent = ctx.actor === "agent";
      // Written for a person: an item, rule, run or watch goes by its name, not by the id the agent knows it by;
      // what an agent left of ids nobody can open is dropped.
      const title = await nameIds(ctx.app, a.title, to, { links: false });
      const body = await nameIds(ctx.app, a.body, to);
      const forPerson = async (s: string | undefined, links = true) => {
        if (!s?.trim()) return undefined;
        const named = await nameIds(ctx.app, s, to, links ? {} : { links: false });
        return agent ? await withoutBareIds(ctx.app, named) || named : named;
      };
      if (hasSend && stage) throw new HttpError(400, "流程进度卡不能批准群提醒");
      const option = async (o: NonNullable<typeof a.options>[number]): Promise<NotifyOption> => {
        if (o.operations) {
          const { noticeChats } = await import("../../context/items/notice-actions.ts");
          const item = await requireItem(ctx.app, a.entity_id!, to, "write");
          const sourceRefs = a.source_refs ?? [];
          const plan = await prepareCard(ctx.app, { userId: to, itemId: item.id, spaceId: item.spaceId, sourceRefs,
            chats: await noticeChats(ctx.app, sourceRefs), module: "items" }, o.operations);
          return { label: o.label, plan };
        }
        if (o.send) {
          const { prepareSend } = await import("../../context/items/notice-send/plan.ts");
          const { plan } = await prepareSend(ctx.app, to, a.entity_id!, a.source_refs ?? [], o.send);
          return { label: o.label, send: plan };
        }
        const then = await forPerson(o.then, false);
        return { label: o.label, ...(then && { then }) };
      };
      const structure: Partial<import("../../kernel/asks/notify.ts").NotifyInput> = need && !stage ? {
        need,
        ...(await forPerson(a.ask, false) ? { ask: await forPerson(a.ask, false) } : {}),
        ...(await forPerson(a.did) ? { did: await forPerson(a.did) } : {}),
        ...(a.options?.length ? { options: await seqMap(a.options, option) } : {}),
      } : {};
      if (structure.options) checkPlans(structure.options.map(o => o.plan));
      const replies = await requireReply(ctx.app, ctx.runId, { sourceRefs: a.source_refs });
      const n = await notify(ctx.app, {
        ...structure,
        title: agent ? await withoutBareIds(ctx.app, title) || title : title,
        body: agent ? await withoutBareIds(ctx.app, body) : body,
        link: stage?.link ?? a.link ?? (ctx.runId ? `#/runs/${ctx.runId}` : null),
        entity: a.entity,
        entityId: a.entity_id,
        userId: to,
        sourceRefs: a.source_refs,
        eventId: a.event_id,
        runId: ctx.runId,
        ...(background ? { agentInitiated: true } : {}),
        // What they asked for in a conversation, or what a handling of someone looking for them found: outside the day's number.
        ...(ctx.actor === "agent" && from && (from.input.mention || !await mayStayQuiet(ctx.app, from)) ? { waited: true } : {}),
        replaces,
        ...(a.tone ? { tone: a.tone } : {}),
        // What the nightly tidy-up found is for the owner to know of in the morning, with the day's other news: never a push of its own.
        ...(from?.kind === "dream" && urgency !== "urgent" ? { urgency: "later" as const } : urgency ? { urgency } : {}),
        // Pushing a matter on suggests; its card must not offer to close or cancel the matter.
        ...(stage || a.entity_id && ctx.runId && await one(ctx.app.db, "select 1 from runs where id = ? and json_extract(input, '$.listenAssist') is not null", ctx.runId) ? { plain: true } : {}),
        // A handling of someone looking for the owner starts only after the owner had their time with the message (mentions/mentions.ts).
        ...(stage || ctx.runId && await one(ctx.app.db, "select 1 from runs where id = ? and json_extract(input, '$.mention') is not null", ctx.runId) ? { graceDone: true } : {}),
      });
      for (const claim of replies) await claim.finish();
      if (from) await noteBatchAction(ctx.app, from, "notify", replies);
      // record_findings 并入的进展没有 run_id，按这次提醒所引的事件或原文认同一条变化。
      if (watched && n.entityId && (need === "act" || need === "decide") &&
          !events.some(e => e.kind !== "created" && (e.id === n.eventId || n.sourceRefs?.length && n.sourceRefs.every(r => e.sourceRefs.includes(r))))) {
        await addItemEvent(ctx.app, n.entityId, "note", truncate(`${n.title}\n${n.body}`.trim(), 1200), "agent", n.sourceRefs, ctx.runId!);
      }
      if (stage?.itemId) await keepFlowCard(ctx.app, stage.itemId, n.id);
      if (stage) return `${replaces ? `已更新这件事的卡片（新 id ${n.id}）` : `已记下（id ${n.id}）`}${urgency === "later" && !replaces ? "：阶段做完的结果不单独推，和别的进展一起在固定时点发给本人" : ""}`;
      if (n.need === "fyi") return `已记下（id ${n.id}）：不推送，本人在事项页和网页的通知列表里能看到。`;
      if (n.replaces && !a.replaces) return `这件事已经有一张本人还没处理的卡片，已把它更新成这次的内容（新 id ${n.id}），不另发。`;
      if (n.need === "result") return `已记下（id ${n.id}）：${n.urgency === "later" ? "和别的结果一起在固定时点发给本人" : n.urgency === "silent" ? "不单独推送，本人在网页的通知列表里能看到" : "已发给本人"}。`;
      return a.replaces ? `已更新通知 ${a.replaces}（新 id ${n.id}）` : `已通知（id ${n.id}；之后状态变了可传 replaces=${n.id} 更新这张卡片）`;
    },
  });
}
