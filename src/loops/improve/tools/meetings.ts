import { def } from "../../../kernel/tools/registry.ts";
import { outcomesSchema, submitOutcomes } from "../../../agents/meeting-outcomes.ts";
import { validateItemRefs } from "../../../context/items/work/evidence.ts";
import { OWNER } from "../../../core/users.ts";
import { runThread } from "../../../kernel/tools/scope.ts";

export function registerMeetingOutcomesTool() {
  def({
    name: "meeting_outcomes",
    description: "会议结束后的整理交这场会对一件事项的结果：决定（谁定的、定了什么）、待办（谁、做什么、什么时候之前）、没定下来的问题，每条引用会议记录材料的行；事项本身的截止时间变了才填 deadline。宿主记成这件事项的变化（同一场会再交不重复记）；事项和这场会的关联还没确认时先问本人。只给会后整理的运行。",
    write: true, schema: outcomesSchema,
    handler: (ctx, a) => {
      validateItemRefs(ctx.app, [...(a.decisions ?? []), ...(a.todos ?? []), ...(a.open_questions ?? []), ...(a.deadline ? [a.deadline] : [])].flatMap((e) => e.refs), ctx.userId ?? OWNER, ctx.spaces, runThread(ctx));
      return submitOutcomes(ctx.app, ctx.runId, ctx.spaces, a);
    },
  });
}
