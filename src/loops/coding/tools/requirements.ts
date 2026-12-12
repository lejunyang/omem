import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { getItem } from "../../../context/items/store.ts";
import { writeSpace } from "../../../kernel/tools/scope.ts";
import { OWNER } from "../../../core/users.ts";
import { itemFor } from "../../../context/items/tools/requirements.ts";

export function registerSplitRequirementsTool() {
  def({
    name: "split_requirements",
    description: "让拆需求的角色（req-splitter，本人可在 Agent 页改它的说明、模型和挂的技能）读一个事项的材料，把需求点和测试点写进业务空间的需求树（后台运行，写的节点待本人确认，涉及的最上层节点自动挂到事项上）。先用 upsert_item 把需求文档、讨论等材料挂好。返回运行 id。",
    write: true,
    schema: z.object({
      item_id: z.string(),
      space: z.string().optional().describe("需求树所在的业务空间，默认事项的空间"),
      note: z.string().max(4000).optional().describe("本人的要求：拆到多细、重点、哪些先不拆"),
    }),
    handler: async (ctx, a) => {
      const item = getItem(ctx.app, itemFor(ctx, a.item_id));
      const target = writeSpace(ctx, a.space ?? item.spaceId);
      const { startReqSplit } = await import("../../../agents/req-split.ts");
      const r = startReqSplit(ctx.app, { itemId: item.id, space: target, note: a.note, userId: ctx.userId ?? OWNER, parentId: ctx.runId });
      return `已开始拆需求点（运行 ${r.id}）：写进空间 ${target} 的需求树，完成后在需求页确认；进度用 read_run 看。`;
    },
  });
}
