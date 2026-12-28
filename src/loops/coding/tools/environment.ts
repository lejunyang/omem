import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { delegatedRun } from "../../../kernel/tools/scope.ts";
import { environmentAction, requestSchema } from "../environment/operations.ts";
import { submitEnvironment } from "../environment/discovery.ts";
import { reportSchema, needSchema } from "../environment/recipe.ts";
import { environmentTarget } from "../environment/access.ts";

export function registerEnvironmentTools() {
  moduleDef("coding")({
    name: "submit_environment",
    description: "只在仓库环境识别时使用。evidence 写项目依据的相对路径。tools 中 sdk 填版本要求，npm 填包名 package 和程序名 name，plugin 选已登记的私有来源 source 和工具版本，provided 表示需预装的命令。setup 优先选项目规定的 manager 和 action，default 表示按声明或锁文件，none 不准备，uncertain 等待确认。",
    schema: reportSchema,
    handler: submitEnvironment,
  });
  moduleDef("coding")({
    name: "request_install",
    description: "编码中缺 SDK 或工具时申请补齐。提交指定仓库和工具，或用 dependencies 要求重装本项目依赖。由宿主核实来源和审批。申请后结束这次回答，勿继续安装、提交完成或把修改项改成阻塞。",
    schema: z.object({ space: z.string().min(1), tool: z.union([needSchema, z.literal("dependencies")]) }).strict(),
    write: true,
    handler: async (ctx, input) => (await import("../environment/requests.ts")).requestInstall(ctx, input),
  });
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
