import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { getGoal, upsertGoal, listGoals, goalSummary } from "../goals.ts";
import { canRead, writeSpace } from "../../../kernel/tools/scope.ts";
import { HttpError } from "../../../core/util.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import "../module/bind.ts";
import { z } from "zod";
import { refs } from "../../../kernel/tools/refs.ts";
import { createCard } from "../cards.ts";
import { refExcerpt, validateItemRefs } from "../../../context/items/work/evidence.ts";

const def = moduleDef("learn");

async function learningGoal(ctx: ToolContext, id: string) {
  const goal = await getGoal(ctx.app, id);
  if (goal.userId !== ctx.userId || !await canRead(ctx, goal.spaceId)) throw new HttpError(404, "学习目标不存在");
  return goal;
}

function registerLearningTools() {
  def({
    name: "create_card",
    readsOwnerData: true,
    description: "创建一张复习卡片（间隔重复）。正面是问题/提示，背面是答案/解释；一卡一知识点。属于某个学习目标时带上 goal。",
    write: true,
    schema: z.object({ front: z.string(), back: z.string(), source_refs: refs, space: z.string().optional(), goal: z.string().optional().describe("学习目标 id") }),
    handler: async (ctx, a) => {
      const goal = a.goal ? await learningGoal(ctx, a.goal) : null;
      const spaceId = await writeSpace(ctx, goal?.spaceId ?? a.space);
      if (a.source_refs?.length) {
        await validateItemRefs(ctx.app, a.source_refs, ctx.userId, ctx.spaces);
        for (const ref of a.source_refs) if (!await refExcerpt(ctx.app, ref, 1, ctx.userId)) throw new HttpError(403, "学习材料不存在或不可读");
      }
      const r = await createCard(ctx.app, { spaceId, front: a.front, back: a.back, sourceRefs: a.source_refs, userId: ctx.userId, goalId: goal?.id ?? null });
      return r.created ? `已创建卡片 ${r.card.id}` : `已有相同卡片 ${r.card.id}`;
    },
  });

  def({
    name: "set_learning_goal",
    readsOwnerData: true,
    description:
      "新建或修改学习目标（本人说“我想学/想练 X”时）：学什么、材料放在哪个空间、每天几张新卡、几点提醒复习。之后每天会从该空间的新材料出卡，到点提醒复习，复习也能在聊天里用 /review 进行。",
    write: true,
    schema: z.object({
      id: z.string().optional().describe("修改已有目标时填"),
      title: z.string().optional().describe("如“英语：开会和写邮件的常用表达”"),
      detail: z.string().optional().describe("具体想达到什么、偏好什么样的卡片"),
      space: z.string().optional().describe("材料所在空间；没有合适的就先用 list_spaces 看，通常是 learning 类空间"),
      daily_new: z.number().int().min(0).max(100).optional(),
      remind_at: z.string().optional().describe("每天提醒复习的时间 HH:MM（本人时区）"),
      status: z.enum(["active", "paused", "done"]).optional(),
    }),
    handler: async (ctx, a) => {
      const existing = a.id ? await learningGoal(ctx, a.id) : null;
      if (existing) await writeSpace(ctx, existing.spaceId);
      const g = await upsertGoal(ctx.app, a.id, {
        title: a.title,
        detail: a.detail,
        spaceId: existing && !a.space ? undefined : await writeSpace(ctx, a.space),
        dailyNew: a.daily_new,
        remindAt: a.remind_at,
        status: a.status,
        userId: ctx.userId,
      });
      return `学习目标 ${g.id}「${g.title}」：空间 ${g.spaceId}，每天 ${g.dailyNew} 张新卡，${g.remindAt} 提醒（${g.status}）。`;
    },
  });
}

function registerLearningProgress() {
  def({
    name: "learning_progress",
    readsOwnerData: true,
    description: "查看学习目标的进度：卡片数、已掌握、到期、近 30 天复习次数与记住率、连续天数、反复忘记的卡。",
    schema: z.object({ goal: z.string().optional() }),
    handler: async (ctx, a) => {
      const goals = a.goal ? [await learningGoal(ctx, a.goal)] : await seqFilter(await listGoals(ctx.app, ctx.userId), g => canRead(ctx, g.spaceId));
      if (!goals.length) return "还没有学习目标。本人想学什么时可以用 set_learning_goal 建一个。";
      return (await seqMap(goals, async (g) => `- ${g.id} [${g.status}] ${(await goalSummary(ctx.app, g)).text}（每天 ${g.dailyNew} 张新卡，${g.remindAt} 提醒）`)).join("\n");
    },
  });
}

registerLearningTools();
registerLearningProgress();
