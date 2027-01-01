import { moduleDef } from "../../../kernel/tools/registry.ts";
import { submitTour, tourSchema } from "../tour/submit.ts";

export function registerTourTool() {
  moduleDef("coding")({
    name: "submit_tour",
    description: "交代码导读：背景、按阅读顺序排的步骤、每段代码的讲解、可以略读的部分。改动大时分几次交，同一编号的步骤后交的替换先交的。宿主逐字核对引文，并回答还有哪些改动没讲到。只在写代码导读的运行里可用。",
    schema: tourSchema,
    handler: (ctx, a) => submitTour(ctx.app, ctx, a),
  });
}
