// A tool token stays a tool token: never pass it to the Web report or accept a viewer from the model.
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { beneficiaryFor } from "../../../kernel/identity/run-subjects.ts";
import { HttpError } from "../../../core/util.ts";
import { usageQuery, usageStats } from "../usage.ts";

moduleDef("insights")({
  name: "read_usage_stats",
  write: false,
  description: "查 omem 自己的使用量：运行次数、上报用量的次数、输入和输出 token，按日期和模型汇总。默认查当前成员；查全员和每位成员汇总传 scope=all，需另行授权。查业务指标用 metric_read。",
  schema: usageQuery,
  handler: async (ctx, args) => {
    if (ctx.role === "guest" || ctx.role === "gatekeeper" || ctx.peer || ctx.boardAccess || ctx.incomingWork)
      throw new HttpError(403, "访客或设备协作不能读取成员用量");
    return JSON.stringify(await usageStats(ctx.app, beneficiaryFor(ctx), args));
  },
});
