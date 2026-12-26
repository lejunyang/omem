import { z } from "zod";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import type {} from "../../../kernel/peers/peer-commands.ts";
import { REPLAY_AXES } from "../../../kernel/config/work.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: { peerCommands: [{
    commands: {
      replays: {
        description: "只读：夜间复盘的状态（定时是否打开、replay-judge 的模型、上次结果或没跑的原因、近 28 天胜平负和评判一致数）和最近的复盘（问题、轴、结论、检查、建议）",
        schema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
        run: async (app, a) => {
          const m = await import("../replay.ts");
          return { status: await m.replayStatus(app), replays: await m.listReplays(app, { limit: a.limit }) };
        },
      },
      "replay-run": {
        description: "立即排一次夜间复盘：不带参数按选题规则挑 replay.max 题；run_id 复盘那一次运行（问答或档案运行），axis 指定轴（R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1）。没给 replay-judge 选模型时不运行并返回原因",
        schema: z.object({ run_id: z.string().regex(/^r[0-9a-z]{6,40}$/).optional(), axis: z.enum(REPLAY_AXES).optional() }),
        run: async (app, a, caller) => {
          const [m, jobs] = await Promise.all([import("../replay.ts"), import("../../../kernel/identity/space-jobs.ts")]);
          return m.scheduleReplays(app, { runId: a.run_id, axis: a.axis }, caller?.user ?? (await jobs.hostAccount(app)).userId);
        },
      },
    },
    // On or off, the judge, the last night; details with `replays`.
    diagnostics: {
      replay: {
        label: "夜间重放",
        run: async (app) => {
          const s = await (await import("../replay.ts")).replayStatus(app);
          return { enabled: s.enabled, judge: s.judge, notice: s.notice, last: s.last, pendingEffects: s.pendingEffects };
        },
      },
    },
  }] },
};
