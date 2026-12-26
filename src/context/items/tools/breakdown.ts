import { nameForOthers } from "../../../core/users.ts";
import { HttpError, webLink } from "../../../core/util.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { BREAKDOWN_KIND, breakdownInput } from "../tracking/breakdown/schema.ts";

export function registerBreakdownTool() {
  moduleDef("lines")({
    name: "propose_breakdown",
    description: "把一条共同的线拆成几件：读过需求文档和群里的讨论以后，交一张表，每行是一件（标题、做什么、谁做、级别、计划哪天、先等哪几行、算进哪个里程碑），每行带依据。宿主存成提议，线的主人或代理负责人在网页上改完确认，才一次建好、挂到线下、连好先后，并告诉每个负责人；这里不会真的建。线下已经有的事项和外部系统里的子单写 item，不要再拆一件，没写到的宿主会自己列上。谁做、哪天、先后，材料里没有就空着，不要猜。同一条线再交一次，会换掉你上次还没确认的那张。",
    write: true, schema: breakdownInput,
    handler: async (ctx, input) => {
      if (!moduleEnabled("tracking")) throw new HttpError(409, "团队跟踪模块关着，不能拆大需求");
      const { app, userId, runId } = ctx, [{ requirePlan }, { openBreakdown }, { decideProposal, submitProposal }] = await Promise.all([import("../tracking/plan/view.ts"), import("../tracking/breakdown/state.ts"), import("../../../kernel/proposals/service.ts")]);
      const line = await requirePlan(app, input.line, userId), old = await openBreakdown(app, line.id);
      if (ctx.spaces && !ctx.spaces.includes(line.spaceId)) throw new HttpError(403, "这条线不在这次运行能用的空间里");
      if (old && old.by !== userId) throw new HttpError(409, `${await nameForOthers(app, old.by ?? line.userId)}交的一张拆分表还在等确认，先处理它`);
      const caller = { userId, runId }, p = await submitProposal(app, caller, { kind: BREAKDOWN_KIND, input });
      if (old) await decideProposal(app, caller, { kind: BREAKDOWN_KIND, id: old.id }, { action: "withdraw", version: old.version });
      return `拆分表交上去了（${p.title}），在等${await nameForOthers(app, line.userId)}或者代理负责人在线页上改好、确认：${webLink(app, `#/work/${line.id}`)}。确认之前什么都没建，不用等。`;
    },
  });
}
// Registered when loaded (src/app/module-code.ts).
registerBreakdownTool();
