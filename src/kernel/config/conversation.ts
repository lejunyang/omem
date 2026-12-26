import { z } from "zod";
import { CHART_STYLES, parseThemeColor } from "../charts/theme.ts";

export const sessionOthersSchema = z.enum(["follow", "material", "separate"]);
export type SessionOthers = z.infer<typeof sessionOthersSchema>;

export const pairScoutSchema = z.object({
  enabled: z.boolean().default(false),
  deliver: z.enum(["hold", "followup"]).default("followup"),
  budgetSeconds: z.number().int().min(10).max(600).default(60),
  holdSeconds: z.number().int().min(0).max(600).default(30),
  maxNotes: z.number().int().min(1).max(8).default(3),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
}).refine(s => s.holdSeconds <= s.budgetSeconds, { path: ["holdSeconds"], message: "回答等待时间不能超过帮查时限" });
export type PairScoutSettings = z.infer<typeof pairScoutSchema>;

export const pairCheckSchema = z.object({
  enabled: z.boolean().default(false),
  deliver: z.enum(["hold", "followup"]).default("followup"),
  budgetSeconds: z.number().int().min(10).max(600).default(45),
  holdSeconds: z.number().int().min(0).max(600).default(45),
  minAnswerChars: z.number().int().min(0).max(10000).default(80),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
}).refine(s => s.holdSeconds <= s.budgetSeconds, { path: ["holdSeconds"], message: "回答等待时间不能超过检查时限" });
export type PairCheckSettings = z.infer<typeof pairCheckSchema>;
export const pairWatchSchema = z.object({
  enabled: z.boolean().default(false),
  afterMinutes: z.number().min(2).max(60).default(5),
  afterToolCalls: z.number().int().min(1).max(1000).default(40),
  everyMinutes: z.number().min(2).max(60).default(5),
  maxLooks: z.number().int().min(1).max(8).default(4),
  budgetSeconds: z.number().int().min(10).max(600).default(60),
  askOwner: z.boolean().default(false),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
});
export type PairWatchSettings = z.infer<typeof pairWatchSchema>;
export const pairDoubleSchema = z.object({
  enabled: z.boolean().default(false),
  ai: z.union([z.string().trim(), z.object({ profile: z.string().min(1), model: z.string().min(1).optional(), effort: z.string().min(1).optional() }).strict()]).default(""),
  timeoutSeconds: z.number().int().min(10).max(600).default(300),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
});
export type PairDoubleSettings = z.infer<typeof pairDoubleSchema>;
/** 改稿：回答没做到这一轮的写法时再写一版。`both` 两版都发，`final` 只发最终那一版。 */
export const pairRewriteSchema = z.object({
  enabled: z.boolean().default(false),
  show: z.enum(["both", "final"]).default("both"),
  /** 重写最多等这么久，到点用原来的。 */
  waitSeconds: z.number().int().min(10).max(600).default(45),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
});
export type PairRewriteSettings = z.infer<typeof pairRewriteSchema>;
export function pairPreset(scout: boolean, check: boolean, watch = false, double = false, rewrite = false) {
  if (watch || double || rewrite) return "custom" as const;
  return check ? scout ? "steady" as const : "custom" as const : scout ? "frugal" as const : "off" as const;
}
export const pairingSchema = z.object({
  preset: z.enum(["off", "frugal", "steady", "custom"]).optional(),
  scout: pairScoutSchema.default(() => pairScoutSchema.parse({})),
  check: pairCheckSchema.default(() => pairCheckSchema.parse({})),
  watch: pairWatchSchema.default(() => pairWatchSchema.parse({})),
  double: pairDoubleSchema.default(() => pairDoubleSchema.parse({})),
  rewrite: pairRewriteSchema.default(() => pairRewriteSchema.parse({})),
}).transform(s => {
  const preset = s.preset ?? pairPreset(s.scout.enabled, s.check.enabled, s.watch.enabled, s.double.enabled, s.rewrite.enabled);
  return { preset, scout: { ...s.scout, enabled: preset === "custom" ? s.scout.enabled : preset !== "off" },
    check: { ...s.check, enabled: preset === "custom" ? s.check.enabled : preset === "steady" },
    watch: { ...s.watch, enabled: preset === "custom" && s.watch.enabled },
    double: { ...s.double, enabled: preset === "custom" && s.double.enabled },
    rewrite: { ...s.rewrite, enabled: preset === "custom" && s.rewrite.enabled } };
});

const chartsSchema = z.object({
  /** 写进飞书文档的图。 */
  document: z.enum(CHART_STYLES).default("press"),
  /** 飞书卡片里的图表和单独发的图片。 */
  message: z.enum(CHART_STYLES).default("lark"),
  /** 主题色：THEME_COLORS 里的一个，或 #rrggbb；空的用风格自己的。 */
  color: z.string().max(12).default("").transform((s, ctx) => parseThemeColor(s) ?? (ctx.addIssue({ code: "custom", message: `不认识的主题色 ${s}：写颜色名或 #1c5d99` }), z.NEVER)),
});

export const conversationFields = {
  /** 回答方式（src/kernel/agent/answer/）。 */
  answers: z.object({
    /** 主人之外的人，认不出角色时按哪一种写。 */
    defaultAudience: z.string().trim().min(1).max(48).default("product-ops"),
    /** 输出检查，按途径（answer、lark-doc、<插件 id>:<工具名>…）：`mode` 盖过模板的 `check`，`template` 是这次运行没选时用的。 */
    outputs: z.record(z.string().min(1).max(120), z.object({
      mode: z.enum(["off", "note", "revise"]).optional(), template: z.string().trim().min(1).max(48).optional(),
    })).default({}),
    /** 报告图表的样子（src/kernel/charts/）：风格按去处定，主题色另选；没指定的图按这里画。 */
    charts: chartsSchema.default(() => chartsSchema.parse({})),
  }).default(() => ({ defaultAudience: "product-ops", outputs: {}, charts: chartsSchema.parse({}) })),
  pairing: pairingSchema.default(() => pairingSchema.parse({})),
  sessions: z
    .object({
      others: sessionOthersSchema.default("follow"),
      turnContextChars: z.number().int().min(256).default(1800),
      /** Keep a thread's agent process alive this long after a reply (ACP agents). */
      liveMinutes: z.number().min(0).default(20),
      /** At most this many live agent processes; the least recently used is released first. */
      maxLive: z.number().int().min(0).default(3),
      /** After this many turns in one agent session, start a fresh one from the thread summary. */
      maxTurns: z.number().int().min(4).default(40),
      /** Background role sessions are separate from interactive conversations. */
      background: z.object({
        enabled: z.boolean().default(true),
        liveMinutes: z.number().min(0).default(60),
        maxLive: z.number().int().min(0).max(8).default(3),
        maxContextRatio: z.number().positive().max(1).default(0.6),
        /**
         * Also start a new session once the context holds more than this many tokens, whatever the
         * window size (a 1M window at 0.6 would otherwise carry 600k into every call). 0: ratio only.
         */
        maxContextTokens: z.number().int().min(0).default(120_000),
      }).default({ enabled: true, liveMinutes: 60, maxLive: 3, maxContextRatio: 0.6, maxContextTokens: 120_000 }),
      /**
       * A coding round continues the previous round's agent session only while that session held at
       * most this many tokens of context; past it (every call of the round would carry the whole
       * history) the round starts a new session that picks the work up from the branch. 0: always new.
       */
      codeResumeMaxTokens: z.number().int().min(0).default(100_000),
      /** Chats (not web, not topics) idle this long start a new thread that remembers the previous one. */
      idleHours: z.number().min(0).default(12),
      /** Wait this long for more messages before starting a turn, so bursts become one turn. */
      mergeMs: z.number().int().min(0).default(1500),
      /** A message that is only material (shared group, forward, image, file) waits this long for the words that usually follow. */
      contentWaitMs: z.number().int().min(0).default(15_000),
    })
    .default(() => ({ others: "follow" as const, turnContextChars: 1800, liveMinutes: 20, maxLive: 3, maxTurns: 40, background: { enabled: true, liveMinutes: 60, maxLive: 3, maxContextRatio: 0.6, maxContextTokens: 120_000 }, codeResumeMaxTokens: 100_000, idleHours: 12, mergeMs: 1500, contentWaitMs: 15_000 })),
};
