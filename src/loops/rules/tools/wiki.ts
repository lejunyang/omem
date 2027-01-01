import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { actingMember } from "../acting.ts";
import { runThread, space } from "../../../kernel/tools/scope.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { modelDisplayName } from "../../../kernel/agent/ai/ai-keys.ts";
import { wikiSpace } from "../../../kernel/tools/turn.ts";

// Nominating what to keep goes with the wiki module (src/context/wiki/module.ts).
const def = moduleDef("wiki");

export function registerNominateDistillTool() {
  def({
    name: "nominate_distill",
    description:
      "提名一处该补或该改的知识，由更强的写作模型复核后写入；自己不改。用到的页面、口径条目、工作文件、记忆或技能缺了东西或过时了，或这次查清了以后还会用到的，就提名。kind：case 排查案例 / knowledge 知识点 / experience 经验 / data 数据口径 / method 查法 / file 工作文件（目录、计划、说明）。target 写要改的那一份（data、file 写 src:<工作文件id>，case、knowledge 写 page:<路径>，experience 写 mem:<id> 或 page:，method 写 skill:<名>），先 search 找有没有，确实没有才不填；已有口径条目的对象不填 target 会被拒。detail 写草稿：要改哪里、改成什么（口径写系统、种类、别名、字段含义、筛选、去重、示例查询和适用的问题；案例写现象、原因、检查步骤；经验写“遇到 X 先看 Y”），让复核的一方只需核对和润色。refs 写依据（材料行引用、run:<id>）；查法的 refs 必须带实际执行查询的 run:<id>。回扫填 task，事项收尾填 item，别的运行都不填；wrong 写当时错在哪；object 写数据对象名。同一份东西已有待写的提名时，这条的草稿和依据会并进去。",
    write: true,
    schema: z.object({
      task: z.string().max(40).optional(),
      item: z.string().max(40).optional(),
      kind: z.enum(["case", "knowledge", "experience", "data", "method", "file"]),
      conclusion: z.string().trim().min(4).max(240),
      target: z.string().trim().max(200).optional(),
      detail: z.string().trim().min(20, "detail 写草稿：要改哪里、改成什么，复核的一方只需核对和润色").max(2000),
      leads: z.array(z.string().max(40)).max(30).optional(),
      why: z.string().trim().max(300).optional(),
      space: z.string().max(60).optional(),
      refs: z.array(z.string().max(200)).max(20).optional(),
      wrong: z.string().trim().max(240).optional(),
      object: z.string().trim().max(120).optional(),
    }),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(400, "nominate_distill 要在一次运行里用");
      if (a.task && a.item) throw new HttpError(400, "task 和 item 只能填一个");
      const { nominate, nominatorOf, STATUS_LABELS } = await import("../../../context/wiki/distill.ts");
      const origin = await nominatorOf(ctx.app, ctx.runId, { task: a.task, item: a.item });
      if (origin === "review") {
        if (ctx.userId !== OWNER || ctx.commandHomeUser === null || actingMember(ctx)) throw new HttpError(403, "只有本人可以在复盘时提名");
        await wikiSpace(ctx, a.space);
        const current = await runThread(ctx);
        const automatic = current ? (await findThread(ctx.app, current))?.settings.conversationReview?.runIds.slice(-20) : undefined;
        const runs = new Set([...(automatic ?? []), ...(a.refs ?? []).filter(ref => ref.startsWith("run:")).map(ref => ref.slice(4))]);
        for (const id of runs) {
          const r = await getRun(ctx.app, id);
          if (r.spaceId) await space(ctx, r.spaceId);
        }
      }
      const by = [ctx.agentProfile, await modelDisplayName(ctx.model)].filter(Boolean).join(" · ") || ctx.role || "agent";
      const r = await nominate(ctx.app, { kind: a.kind, conclusion: a.conclusion, why: a.why, space: a.space, refs: a.refs, wrong: a.wrong, object: a.object, target: a.target, detail: a.detail, leads: a.leads, taskId: a.task, itemId: a.item, origin, by, runId: ctx.runId, userId: ctx.userId, readScope: ctx.spaces, readers: readersFor(ctx) });
      const receipt = `已提名 ${r.id}（${STATUS_LABELS[r.status]}）${r.note ? `：${r.note}` : ""}`;
      return !a.target && (a.kind === "knowledge" || a.kind === "case") && await isOwner(ctx.app, ctx.userId)
        ? `${receipt}。可在「数据 → 知识 → 留下了什么」查看提名进度。` : receipt;
    },
  });
}
