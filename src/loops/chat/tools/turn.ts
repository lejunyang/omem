import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { pairMergeSchema } from "../pair/pair-doubles.ts";
import { pairVerdictSchema } from "../pair/pair-checks.ts";
import { pairLookSchema } from "../pair/pair-looks.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { scopeFor } from "../../../core/users.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { HttpError } from "../../../core/util.ts";
import { canAccessRun } from "../../../kernel/identity/permissions.ts";
import { say } from "../say.ts";

export function registerChatTurnTools() {
  def({
    name: "pair_merge",
    description: "Pair 双答合成交摘要：一致、只有一边有、矛盾、已核对、留给本人各几点。完整最终回答照常输出。",
    schema: pairMergeSchema,
    handler: async (ctx, a) => {
      const { addPairMerge } = await import("../pair/pair-doubles.ts");
      return addPairMerge(ctx, a);
    },
  });

  def({
    name: "pair_progress",
    description: "帮查的 Pair 读本轮工作进展：最近十条检索、已打开或引用的出处、计划和工具标题、已交的提醒。",
    schema: z.object({}),
    handler: async ctx => {
      const { pairToolRecord, pairProgress } = await import("../pair/pair-notes.ts");
      return JSON.stringify(await pairProgress(ctx.app, pairToolRecord(ctx)));
    },
  });

  def({
    name: "pair_note",
    description: "帮查的 Pair 交一条相关材料，写明出处和为什么相关。已看过的不再送，超出本轮上限会拒绝。",
    schema: z.object({ ref: z.string().min(1).max(500), why: z.string().trim().min(1).max(120), quote: z.string().max(200).optional() }),
    handler: async (ctx, a) => {
      const { pairToolRecord, addPairNote } = await import("../pair/pair-notes.ts");
      return addPairNote(ctx.app, pairToolRecord(ctx, "pair-scout"), a);
    },
  });

  def({
    name: "pair_verdict",
    description: "检查的 Pair 一次交齐五项清单：yes/no/na。每个 no 写缺口、提问或出处依据与 must/minor；没有 no 就通过。",
    schema: pairVerdictSchema,
    handler: async (ctx, a) => {
      const { pairToolRecord } = await import("../pair/pair-notes.ts");
      const { addPairVerdict } = await import("../pair/pair-checks.ts");
      return addPairVerdict(ctx.app, pairToolRecord(ctx, "pair-checker"), ctx.runId!, a);
    },
  });

  def({
    name: "pair_look",
    description: "Pair 盯着交一次进展结论：正常、具体建议或请本人定方向。拿不准交正常。",
    schema: pairLookSchema,
    handler: async (ctx, a) => {
      const { pairToolRecord } = await import("../pair/pair-notes.ts");
      const rec = pairToolRecord(ctx, "pair-watcher");
      return rec.look!(ctx.runId!, a);
    },
  });

  def({
    name: "pass_to_turn", write: true,
    description: "把和手头工作有关的消息交给工作轮。多个工作轮时填快照的 run_id。只转交一次。",
    schema: z.object({ run_id: z.string().optional() }),
    handler: async (ctx, a) => {
      const { frontToolRun, passToTurn } = await import("../front-desk.ts");
      return passToTurn(ctx.app, await frontToolRun(ctx), a.run_id);
    },
  });

  def({
    name: "stop_turn", write: true,
    description: "只在明确要求停止时用。多个工作轮时填快照的 run_id。只停该轮，不停已派出的任务。",
    schema: z.object({ reason: z.string().trim().min(1).max(300), run_id: z.string().optional() }),
    handler: async (ctx, a) => {
      const { frontToolRun, stopWorkingTurn } = await import("../front-desk.ts");
      return stopWorkingTurn(ctx.app, await frontToolRun(ctx), a.reason, a.run_id);
    },
  });

  def({
    name: "start_separate", write: true,
    description: "另一件事而且不能当场答：另开会话并行做，飞书从对方那条消息下开话题。title 只写要做的事，不写谁提的。成功后直接结束。",
    schema: z.object({ title: z.string().trim().min(1).max(100) }),
    handler: async (ctx, a) => {
      const { frontToolRun } = await import("../front-desk.ts");
      return (await import("../front-separate.ts")).startSeparate(ctx.app, await frontToolRun(ctx), a.title);
    },
  });

  def({
    name: "use_owner_login", write: true, readsOwnerData: true,
    available: (_app, _userId, turn) => turn?.role === "front-desk",
    description: "成员明确要求借用登录时，为当前会话里自己的工作轮申请。写明用途，账号持有人同意后只读命令才可借用。持有人本人明确说要给成员或同事用自己的登录时可直接放行。多个工作轮填快照的 run_id。",
    schema: z.object({ run_id: z.string().optional(), purpose: z.string().trim().min(1).max(200).optional() }),
    handler: async (ctx, a) => {
      const { requestOwnerLogin } = await import("../front-desk.ts");
      return requestOwnerLogin(ctx, a.run_id, a.purpose);
    },
  });

  def({
    name: "hand_to_assistant", write: true,
    description: "另一件事，留在这里由主助手单独答：只有规则在跑就马上答，有对话轮在做就排在它后面。转交后直接结束。",
    schema: z.object({}),
    handler: async (ctx) => {
      const { frontToolRun, handToAssistant } = await import("../front-desk.ts");
      return handToAssistant(ctx.app, await frontToolRun(ctx));
    },
  });

  def({
    name: "revise_reply_outcome",
    description:
      "改判一条回复的结果：read_run 里“按后续消息标的结果”和你读到的后续消息对不上时用（那个标注是决策模型或回扫给的，会错）。label：resolved 提问的人接受了 / next 在结果上提了下一步（原来要的已经答到）/ supplement 原来要的没答全 / corrected 答错、答非所问、让重查 / taken_over 本人或别人自己答了 / unrelated 后面的话看不出。原来的标注保留，之后以你的为准；why 写一句依据（哪句话说明了什么）。",
    write: true,
    schema: z.object({ run_id: z.string(), label: z.enum(["resolved", "next", "supplement", "corrected", "taken_over", "unrelated"]), why: z.string().trim().min(2).max(400) }),
    handler: async (ctx, a) => {
      const r = await getRun(ctx.app, a.run_id);
      const allowed = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
      if (r.spaceId && allowed && !allowed.includes(r.spaceId)) throw new HttpError(403, "不能访问该运行的空间");
      if (await runUser(ctx.app, r.id) !== ctx.userId || (r.spaceId && ctx.writable && !ctx.writable.includes(r.spaceId)) ||
          !await canAccessRun(ctx.app, ctx.userId, r.id, "runs.operate")) throw new HttpError(403, "只能改判自己有权操作的运行");
      const { REPLY_LABELS, reviseReply } = await import("../reply-outcomes.ts");
      const o = await reviseReply(ctx.app, a.run_id, a.label, ctx.actor === "user" ? "本人" : ctx.agentProfile ?? "Agent", a.why);
      return `已改判：${REPLY_LABELS[o.label!]}${o.first ? `（原先标的是 ${REPLY_LABELS[o.first.label]}）` : ""}`;
    },
  });
}

export function registerTakeOverRunTool() {
  def({
    name: "take_over_run",
    description:
      "接手一个正在后台办同一件事的运行（“同时在办的相关工作”里列出的：巡检、有人找你的处理、盯群、唤醒、规则触发的 Agent）：停下它，并拿到它已经查到的——最后写的文字、写过的工作文件、碰过的事项、已经发出的消息，接着做而不用重查。只在本人正在问你同一件事、由你来回答更合适时用；它已经结束的也可以用来取它的结果。编码交办和评审用 stop_code_run。",
    write: true,
    schema: z.object({ run_id: z.string() }),
    handler: async (ctx, a) => {
      const r = await getRun(ctx.app, a.run_id);
      const allowed = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
      if (r.spaceId && allowed && !allowed.includes(r.spaceId)) throw new HttpError(403, "不能访问该运行的空间");
      if ((r.spaceId && ctx.writable && !ctx.writable.includes(r.spaceId)) || !await canAccessRun(ctx.app, ctx.userId, r.id, "runs.operate")) throw new HttpError(403, "不能操作这个运行");
      const { takeOverRun } = await import("../awareness.ts");
      return takeOverRun(ctx.app, { runId: ctx.runId, userId: ctx.userId }, a.run_id);
    },
  });
}

export function registerSayTool() {
  def({
    name: "say",
    write: true,
    description: "对话进行中记一句进展：追加在这一轮的进展里（飞书上是同一张卡片，不另发消息），最后的回答会整体替换它。只写对方现在用得上的：已确定的阶段结论、卡在哪、要对方知道或决定的事，被问进度时答一句。不写正在做的动作（在读什么、改哪一处、跑什么命令）和客套话，没有新结论就不说。说过的不保留，结论都要写进最后的回答。",
    schema: z.object({ text: z.string().trim().min(1).max(1500).describe("这一条进展（Markdown，一两句）") }),
    handler: (ctx, a) => say(ctx, a.text),
  });
}
