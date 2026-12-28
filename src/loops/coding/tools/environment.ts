import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { delegatedRun } from "../../../kernel/tools/scope.ts";
import { environmentAction, requestSchema } from "../environment/operations.ts";
import { environmentTarget } from "../environment/access.ts";

export function registerEnvironmentTools() {
  moduleDef("coding")({
    name: "code_environment",
    description: "查交办的环境和检查状态（status）。用户要求时重跑当前提交的仓库检查（check），或重新准备环境再检查（repair）。等待环境时 resume 从原步骤继续，repair 会先重新准备。均不代确认推送。只接受已登记的仓库和检查命令。",
    schema: requestSchema.extend({ run_id: z.string().min(1) }),
    write: true,
    handler: async (ctx, { run_id, ...request }) => {
      if (ctx.peer || ctx.view || ctx.shadow) throw new HttpError(403, "本次不能操作交办环境。");
      const { first } = await environmentTarget(ctx.app, run_id, ctx.userId);
      await delegatedRun(ctx, first);
      return JSON.stringify(await environmentAction(ctx.app, ctx.userId, run_id, request));
    },
  });
}
