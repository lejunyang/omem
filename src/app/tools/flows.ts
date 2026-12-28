import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { scopeFor } from "../../core/users.ts";
import { requireItem } from "../../context/items/access.ts";
import { HttpError } from "../../core/util.ts";
import { def, moduleDef } from "../../kernel/tools/registry.ts";
import { changeSchema } from "../../context/items/changes/change-step-store.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import { flowItem, flowActor } from "../../context/items/tools/flow.ts";
import { flowRefs } from "../../loops/designs/tools/objects.ts";
import { evidenceTextSchema } from "../../kernel/agent/run/artifacts.ts";
import { checkBrief } from "../../loops/supervise/brief.ts";
import { checkEvidencePaths } from "../../context/sources/tools/resolve.ts";
import { reconcileResultSchema } from "../../loops/flows/reconcile-schema.ts";
import { channelPost } from "../../kernel/tools/channel-points.ts";

/**
 * A stage handed to the caller on someone else's item (loops/flows/people.ts): they may report on that stage
 * with only read access to the item, and what they say is their own word (`person`), never the owner's.
 */
async function heldStage(ctx: ToolContext, itemId: string, stageId: string) {
  const userId = ctx.userId;
  if (!await (await import("../../loops/flows/people.ts")).holdsStage(ctx.app, itemId, stageId, userId)) return null;
  const item = await requireItem(ctx.app, itemId, userId, "read");
  if (item.userId === userId) return null;
  const readable = await scopeFor(ctx.app, userId, ctx.spaces);
  if (readable && !readable.includes(item.spaceId)) throw new HttpError(403, "不能访问或修改该事项的流程");
  return { item, by: { actor: "person", userId, runId: ctx.runId ?? undefined } };
}

export function registerNoteItemChangeTool() {
  def({
    name: "note_item_change", description: "交代这批新内容让本次跟进的事项（或任务里列出的同群其他事项，只能引用这批里那个群的行）变了什么；一条只说一个变化，每条带材料的行引用：批次里给出的材料行，或这批整理结果引用的行（读过前后几行的也可以引用那几行），不引用整理结果的 id。范围内的反馈可用 fold: in-scope 并进流程；deadline 填 due，直接更新。精读只能给任务里“关联的事项”记变化。",
    write: true, schema: changeSchema,
    handler: async (ctx, a) => {
      if (!ctx.runId || ctx.role !== "item-follow" && ctx.role !== "ingest") throw new HttpError(403, "只有 item-follow 和带事项的精读能交事项变化");
      const follow = await import("../../loops/flows/follow/index.ts");
      // Another item following the group this run read (someone else's too): the host checks it is listed
      // and cites only that group's lines of the batch, which its person may read (loops/flows/follow/index.ts).
      if (!follow.mateOf(await getRun(ctx.app, ctx.runId), a.item)) await flowItem(ctx, a.item, "write");
      await flowRefs(ctx, a.refs);
      return JSON.stringify(await follow.noteItemChange(ctx.app, ctx.runId, a));
    },
  });
}

export function registerFlowStageTools() {
  moduleDef("flows")({
    name: "stage_report", description: "交代流程里一个阶段的结果。note 和 waiting_on 是写给本人看的：直接写结论和等的人或事（waiting_on 不用以“等”开头），不写运行、提问之类的内部编号。done：做完了，至少附一项依据（材料引用、运行、交办、方案）；要直接附证据正文用 evidence_text。要本人确认或由本人承担的阶段通常要本人确认，核对进展时查实本人已完成普通阶段，才可直接标为完成。blocked：做不下去，waiting_on 写等谁或等什么；要本人在几个做法里选一个时用 choices，每个做法成为卡片上的一个按钮，note 只写现状和为什么要选，不再列做法；等本人看、改或确认某份东西（表格、文档、预览页）时，把它的地址放进 links，卡片上直接能点开；结果说不清、要不要继续定不下来时加 unsure: true，允许按这一轮的升档预算重做。skip：写原因；不能代本人跳过，只有在核对指定阶段时查到本人明确说这一段这次不做，并能引用原话时，才可补记普通本人阶段的跳过，不能代过显式确认。交给某个人（by: person）的阶段：他自己说做完了就算（要本人点头的阶段再问本人），别人替他说做完了会先发卡片问他；事项不是你的、只是这一段交给了你时，你只能交这一段的 done / blocked。",
    write: true, schema: z.object({ item: z.string(), stage: z.string(), state: z.enum(["done", "blocked", "skip"]), note: z.string().trim().min(1).max(4000), evidence: z.array(z.string()).max(50).optional(), evidence_text: evidenceTextSchema, links: z.array(z.object({ label: z.string().trim().min(1).max(80).describe("一句话说是什么，如“埋点核对表”"), url: z.string().trim().max(2000).describe("http(s) 地址") })).max(10).optional().describe("要本人打开的产物：表格、文档、预览页。传了就替换这一段之前交的链接，传空数组清掉"), waiting_on: z.string().max(300).optional(), unsure: z.boolean().optional(),
      choices: z.array(z.object({ label: z.string().trim().min(1).max(16).describe("按钮上的字，16 字以内，如“按推荐改并写表”"), detail: z.string().trim().max(200).optional().describe("一行说这个做法具体做什么"), recommended: z.boolean().optional().describe("推荐的那个标 true，最多一个") })).min(2).max(4).optional()
        .describe("仅 blocked：要本人选的 2 到 4 个做法。本人点哪个，这一段就带着他的选择重新开始"),
      retry_at: z.string().min(1).max(40).optional().describe("仅 blocked：暂时等外部恢复时填带时区的 ISO 8601 最早重试时间；note 写已做的步骤和最后的错误，宿主最多自动重试三次，到上限才问本人。"),
      already_resolved: z.boolean().optional().describe("仅用于核对流程进展：确有依据说明卡住或等开始的助手阶段已在别处完成或被现实越过时，随 done / skip 补记，不再问要不要开始。note 写谁做了什么，evidence 附依据。不能替本人拍板或绕过宿主检查。") }), handler: async (ctx, a) => {
      checkBrief(a.note, "note ");
      const held = await heldStage(ctx, a.item, a.stage);
      if (!held) await flowItem(ctx, a.item, "flow");
      const flow = await (await import("../../loops/flows/store.ts")).itemFlow(ctx.app, a.item);
      if (!flow || flow.endedAt) throw new HttpError(409, "事项没有进行中的流程。用 upsert_item 的 id 和 note 记进展；要改状态再传 status。");
      checkEvidencePaths(ctx, a.evidence ?? []);
      await flowRefs(ctx, a.evidence ?? [], a.item);
      return JSON.stringify(await (await import("../../loops/flows/engine.ts")).reportStage(ctx.app, a.item, a.stage, { ...a, waitingOn: a.waiting_on }, held?.by ?? flowActor(ctx)));
    },
  });

  moduleDef("flows")({
    name: "stage_reopen", description: "重开事项的一个阶段，写原因及依据；下游等开始的卡片撤回，已完成阶段变成待复核，已跳过的保持跳过。正在做的下游助手阶段先停下，等新结果再做；本人承担的阶段只标待复核。核对进展时发现卡住的助手运行已拿到原来缺的材料，可附新依据重做。",
    write: true, schema: z.object({ item: z.string(), stage: z.string(), reason: z.string().trim().min(1).max(4000), refs: z.array(z.string()).max(50).optional() }), handler: async (ctx, a) => {
      const item = await flowItem(ctx, a.item, "flow"), refs = a.refs ?? [], by = flowActor(ctx);
      await flowRefs(ctx, refs, a.item);
      const mention = ctx.runId ? (await getRun(ctx.app, ctx.runId)).input.mention as import("../../loops/mentions/channel.ts").MentionInfo | undefined : undefined;
      if (mention) return JSON.stringify(await (await import("../../loops/mentions/flow.ts")).reopenFromMention(ctx.app, item, a.stage, a.reason, refs, by, mention));
      return JSON.stringify(await (await import("../../loops/flows/engine.ts")).reopenStage(ctx.app, a.item, a.stage, a.reason, refs, by));
    },
  });
}

export function registerSubmitFlowReconcileTool() {
  moduleDef("flows")({
    name: "submit_flow_reconcile", description: "交一行结论。目的已达成或不再成立用 finish（reason、evidence、可选 close_item），不与 steps 同交。每个卡住阶段最多一个下一步：external（等外部恢复，填 retry_at 和恢复后核对什么）、assistant（原助手能完成，action 写具体指示）、owner（只有本人有权限或需要本人决策，why_owner 写明原因，action 写最小的一步）。普通本人阶段用 external 记下次核对时间，或在计划时间至少过一小时又查不到时用 owner 在进展里问一句，不附草稿。有依据就填 evidence；其它阶段要本人代联系时可附 person、draft、关联群 chat。已有自动回复授权时机器人经关联群发。没变化不交 steps，不通知。",
    write: true, schema: reconcileResultSchema,
    handler: async (ctx, a) => {
      if (ctx.role !== "flow-reconcile" || !ctx.runId) throw new HttpError(403, "只有核对流程进展的运行可以交结论");
      const item = await flowItem(ctx, a.item, "flow");
      if (a.finish) await flowRefs(ctx, a.finish.evidence, a.item);
      for (const step of a.steps ?? []) if (step.evidence?.length) await flowRefs(ctx, step.evidence, a.item);
      const next = await (await import("../../loops/flows/reconcile.ts")).submitReconcile(ctx.app, await getRun(ctx.app, ctx.runId), a, item.userId,
        (chat, draft) => channelPost(ctx, chat, draft));
      return JSON.stringify({ ok: true, next });
    },
  });
}
