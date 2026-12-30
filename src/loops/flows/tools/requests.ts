import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { writeSpace } from "../../../kernel/tools/scope.ts";
import { ownTurn } from "../../../kernel/tools/turn.ts";
import { getRun } from "../../../kernel/agent/runs/read.ts";
import { canOfferRequest, requestPermit } from "../requests/policy.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/** 他这一轮说的最后一句：受理以后记在事项上，上线了回到它下面告诉他。 */
const saidIn = async (ctx: ToolContext) => { const id = ctx.runId && ((await getRun(ctx.app, ctx.runId)).input.messageIds as string[] | undefined)?.at(-1); return id ? `msg:${id}` : null; };

export function registerProposeRequestTool() {
  moduleDef("flows")({
    name: "propose_request",
    available: (app, userId, turn) => canOfferRequest(app, userId, turn?.runId),
    description: "只在对方私聊或在群里 @ 你，明确要提需求、走需求流程，或提出需要开发上线的产品改动时受理。搭看板、改配置、写报告等直接用相应技能和工具办，直接交办编码用 delegate_code。宿主查重、定级，发一张受理卡给要点头的人，写明走什么流程、替他建哪几张外部单子和每个字段；点头以后才建事项、开始流程、用他自己的登录建单，全程不用你再建。说不清的先用 ask_user 问，标题、做什么、怎么算做完这几样都算在内最多问三个问题，能从话里定的不问。提问、讨论、查问题、只要记一笔的待办不用它；群里没有 @ 你的话不受理。",
    write: true,
    schema: z.object({
      title: z.string().trim().min(2).max(120).describe("一句话的标题，写要做成什么，如“列表页加导出按钮”"),
      detail: z.string().trim().min(2).max(4000).describe("做什么：他说的范围和要求，不加他没说的"),
      done: z.string().trim().min(2).max(1000).describe("怎么算做完：能照着验的一两条"),
      owner: z.string().trim().max(200).optional().describe("谁来做：omem 里的名字或 id；没说就是他自己"),
      due: z.string().optional().describe("什么时候要，YYYY-MM-DD；没说就不写"),
      tier: z.string().optional().describe("级别的编号，只在他亲口说过、或你问过他之后写；不写由宿主定"),
      space: z.string().optional().describe("归哪个空间；群里说的默认是这个群的空间，私聊时按他说的项目写"),
      another: z.boolean().optional().describe("同一段话里说了几件需求，这是已经受理的那件之外的另一件"),
    }),
    handler: async (ctx, { space, ...a }) => {
      if (!moduleEnabled("tracking")) throw new HttpError(409, "团队跟踪模块关着，不能受理需求；要记一件事用 upsert_item");
      if (!ctx.runId || !await ownTurn(ctx)) throw new HttpError(403, "只受理正在和你说话的人这一轮亲口说的需求；群里没有 @ 你的话、规则和巡检看到的都不受理");
      const spaceId = await writeSpace(ctx, space, "items.edit");
      const pmo = await requestPermit(ctx.app, ctx.runId, spaceId);
      return (await import("../requests/accept.ts")).proposeRequest(ctx.app, { ...a, pmo, spaceId, userId: ctx.userId, ref: await saidIn(ctx) });
    },
  });
}
