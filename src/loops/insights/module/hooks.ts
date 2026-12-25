import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import type {} from "../../../kernel/peers/peer-commands.ts";
import { insightFilters } from "../filters.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: { peerCommands: [{ commands: {
    insights: {
      description: "数据页的统计：用了多少、用在哪、质量、交付、知识和时间（只读；不含消息正文）",
      schema: insightFilters.strict(),
      run: async (app, args) => {
        const { insights, readAhead } = await import("../insights.ts");
        await readAhead(app, "owner", args);
        return insights(app, "owner", args);
      },
    },
  } }] },
};
