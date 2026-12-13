import { z } from "zod";

/**
 * Nightly replay (src/loops/improve/replay.ts, docs/v2/loops/replay.md). Signals a past run shows, and the axes a
 * variant arm may change: retrieval (R1 deep search, R2 related spaces, R3 a research profile), source
 * levels (S1 focus+reference only, S2 ignore too), memories (M1 without the ones the run touched, M2
 * none, M3 without digest-written experience), the Wiki (W1 no pages, W2 pages first), the model
 * (A1 one step down, A2 one step up). `random` picks any axis that applies (a control).
 */
export const REPLAY_SIGNALS = ["negative", "correction", "notFound", "timeout", "slow", "normal", "positive"] as const;
export const REPLAY_AXES = ["R1", "R2", "R3", "S1", "S2", "M1", "M2", "M3", "W1", "W2", "A1", "A2", "K1"] as const;
export type ReplaySignal = (typeof REPLAY_SIGNALS)[number];
export type ReplayAxis = (typeof REPLAY_AXES)[number];
export const DEFAULT_REPLAY_TASK_TYPES = ["事实查询", "汇总计数", "代码路径", "时间线与变化", "排查", "写作"];
export const DEFAULT_REPLAY_PLAN: Record<ReplaySignal, (ReplayAxis | "random")[]> = {
  negative: ["M1", "K1", "S1", "W1", "A2"],
  correction: ["M1", "K1", "S1", "W1", "A2"],
  notFound: ["S2", "R2", "R1", "R3", "A2"],
  timeout: ["A1"],
  slow: ["K1", "A1", "M3"],
  normal: ["K1", "A1"],
  positive: ["random"],
};
const replayAxes = z.array(z.enum([...REPLAY_AXES, "random"])).max(14);
const replayPlanSchema = z.object(Object.fromEntries(REPLAY_SIGNALS.map((s) => [s, replayAxes.default(DEFAULT_REPLAY_PLAN[s])])) as Record<ReplaySignal, z.ZodDefault<typeof replayAxes>>);

export const excludedReviewModelsSchema = z.array(z.string().trim().min(1).max(128)).max(32).optional();

/** Light = today's single reviewer; heavier tiers add independent checks for larger changes. */
export function defaultReviewTiers() {
  return [
    { id: "full", name: "完整", guide: "", checks: ["reviewer", "review-simplify", "review-arch", "review-business", "review-history", "review-style"], maxRounds: 3, lead: true, confirmPlan: true, rotateModels: false,
      when: { any: [{ field: "change.repos", op: "gte", value: 2 }, { field: "change.lines", op: "gte", value: 600 }, { field: "change.paths", op: "contains", value: "migration" }] } },
    { id: "standard", name: "标准", guide: "", checks: ["reviewer", "review-simplify", "review-business"], maxRounds: 3, lead: true, confirmPlan: false, rotateModels: false,
      when: { any: [{ field: "change.lines", op: "gte", value: 80 }, { field: "change.files", op: "gte", value: 3 }] } },
    { id: "light", name: "轻", guide: "", checks: ["reviewer"], maxRounds: 3, lead: false, confirmPlan: false, rotateModels: false, when: null },
  ];
}

export const supervisorAiSchema = z.object({
  profile: z.string().min(1), model: z.string().min(1).optional(), effort: z.string().min(1).optional(),
});

/** Where a member's routine runs may take their AI from (items/member-routine.ts), tried in this order. */
export const MEMBER_ACCOUNT_USES = ["own", "shared", "owner"] as const;
const hhmm = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/);
const memberAssistShape = {
  /** The routine work on their own lines: the daily look, steps started by themselves, follow-ups, flow take-overs and checks, the wrap-up. */
  routine: z.boolean(),
  /** Whose AI those runs may use, in order: their own login, a shared backend (`agents.members.order` items with `use: shared`), the owner's login. */
  uses: z.array(z.enum(MEMBER_ACCOUNT_USES)).min(1).max(3).refine((u) => new Set(u).size === u.length, "账号来源不能重复"),
  /** At most this many such runs a day for the person. */
  perDay: z.number().int().min(0).max(200),
  /** Their own 关注 (stored now; phase 2 of docs/v2/context/team-work.md uses it). */
  listen: z.boolean(),
  /** Their own skills, read only by their own runs (agents/personal-skills.ts, docs/v2/context/personal-skills.md). */
  skills: z.boolean(),
  /** Their own morning card (items/today.ts), at `todayAt` (null: the owner's `notify.today.at`). */
  today: z.boolean(),
  todayAt: hhmm.nullable(),
  /** A notice with the review when a flow on one of their items ends (loops/flows/review.ts). */
  flowReview: z.boolean(),
  /** Item notices the assistant starts by itself go to their Feishu (core/item-push.ts). */
  push: z.boolean(),
};
export const memberAssistValues = z.object({
  routine: memberAssistShape.routine.default(false),
  uses: memberAssistShape.uses.default(["own", "shared"]),
  perDay: memberAssistShape.perDay.default(12),
  listen: memberAssistShape.listen.default(false),
  skills: memberAssistShape.skills.default(false),
  today: memberAssistShape.today.default(false),
  todayAt: memberAssistShape.todayAt.default(null),
  flowReview: memberAssistShape.flowReview.default(false),
  push: memberAssistShape.push.default(false),
});
export const memberAssistOverride = z.object(memberAssistShape).partial();
export type MemberAssist = z.infer<typeof memberAssistValues>;
export type MemberAssistOverride = z.infer<typeof memberAssistOverride>;

export const workFields = {
  /**
   * Code review after a delegation (docs/v2/loops/coding/review.md): ordered tiers, the first whose condition
   * matches the change decides which review checks run; checks are built-in review roles or agent
   * specs. Conditions use the rule condition shape and are validated in src/loops/coding/review/review.ts.
   */
  review: z
    .object({
      tiers: z.array(z.object({
        id: z.string().regex(/^[a-z0-9-]{1,32}$/),
        name: z.string().trim().min(1).max(20),
        when: z.any().nullable().default(null),
        /** The owner's words on when this tier fits; a model weighs them against the change. */
        guide: z.string().max(2000).default(""),
        checks: z.array(z.string()).min(1).max(12),
        maxRounds: z.number().int().min(1).max(10).default(3),
        /** review-lead rules on the findings each round (merge, accept / reject, what to re-review, when to stop). */
        lead: z.boolean().default(false),
        /** The plan (tier, checks, reasons) waits for the owner's OK before reviews start. */
        confirmPlan: z.boolean().default(false),
        /** From the second round each check runs on the next model of `rotation`. */
        rotateModels: z.boolean().optional(),
      })).min(1).max(12).default(() => defaultReviewTiers()),
      checks: z.record(z.string(), z.object({
        label: z.string().trim().min(1).max(12),
        blocks: z.enum(["blocker", "major", "minor"]).default("major"),
        when: z.any().nullable().default(null),
        guide: z.string().max(2000).default(""),
      })).default({}),
      /** Accepted review findings may become curated conventions of one repository. */
      lessons: z.object({ auto: z.boolean().default(true), max: z.number().int().min(1).max(100).default(30) }).default({ auto: true, max: 30 }).optional(),
      /** With a lead, rounds re-review only the checks the fixes touch; every this many rounds all run again. */
      rereviewAllEvery: z.number().int().min(1).max(10).default(2),
      excludedModels: excludedReviewModelsSchema,
      /** Prefer a different maker than the coder; require only adds a warning when unavailable. */
      crossFamily: z.enum(["off", "prefer", "require"]).optional(),
      /** The models review rounds rotate through (tiers with `rotateModels`, or the owner's choice for a delegation). */
      rotation: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).max(12).optional(),
    })
    .default(() => ({ tiers: defaultReviewTiers(), checks: {}, lessons: { auto: true, max: 30 }, rereviewAllEvery: 2, rotation: [], crossFamily: "prefer" as const })),
  /**
   * What the owner turns on for the members' assistants (docs/v2/context/team-work.md 第 1、2 节, core/member-assist.ts):
   * a default for every member and an override per member (`people`, by user id; a key left out follows the
   * default). Owner only. A member may turn `push` and `today` off (or back on) for themselves in their own
   * settings, except where the owner's override for them says off.
   */
  members: z.object({
    /** Installed instances keep the original owner access. Team setups can limit the owner to their own personal space. */
    ownerSeesPersonal: z.boolean().default(true),
    assist: z.object({
      defaults: memberAssistValues.default(() => memberAssistValues.parse({})),
      people: z.record(z.string().min(1).max(100), memberAssistOverride).default(() => ({})),
    }).default(() => ({ defaults: memberAssistValues.parse({}), people: {} })),
  }).default(() => ({ ownerSeesPersonal: true, assist: { defaults: memberAssistValues.parse({}), people: {} } })),
  /**
   * The heartbeat (agents/jobs.ts): due reminders are delivered by the host; the agent is only needed
   * when new material may bear on something watched or waited for. `gate: decision` asks the decision
   * model first (agents/heartbeat-gate.ts) and skips the agent on a "no"; what was skipped is handed
   * to the agent in a full sweep at least every `sweepHours`. `off`: the agent looks every time.
   */
  heartbeat: z
    .object({ gate: z.enum(["off", "decision"]).default("decision"), sweepHours: z.number().min(1).max(72).default(12) })
    .default({ gate: "decision", sweepHours: 12 }),
  /**
   * Nightly replay (docs/v2/loops/replay.md): the scheduled job `replay` (off by default) picks `max` past
   * questions a night and answers each again as of its time, a baseline re-run against one variant.
   * No token limits: the owner sets how many questions; each arm is an ordinary run with its usual
   * time limit. The judge is the built-in role replay-judge, whose AI the owner must choose first.
   */
  replay: z
    .object({
      skills: z.object({ adoptAfter: z.number().int().min(0).default(2) }).default(() => ({ adoptAfter: 2 })),
      max: z.number().int().min(1).max(20).default(1),
      /** Questions are picked from runs of the last this many days. */
      days: z.number().int().min(1).max(14).default(3),
      /** Task types the judge labels questions with (routing evidence is kept per type). */
      taskTypes: z.array(z.string().trim().min(1).max(20)).min(1).max(20).default(DEFAULT_REPLAY_TASK_TYPES),
      /** Signal → axes to try in order; the first that applies and was not tried on that question is used. */
      plan: replayPlanSchema.default(() => structuredClone(DEFAULT_REPLAY_PLAN)),
      /** The A axis: models from cheaper to stronger. Without it, one effort level down / up on the same model. */
      models: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).max(12).default([]),
    })
    .prefault({}),
  /**
   * Items close themselves: one with no new progress for `days[kind]` (counted from its
   * last activity: the owner touching it or new evidence) becomes "expired"; a reminder
   * expires `days.reminder` after its time. A due or reminder time still ahead holds it open.
   * `infer`: an item whose source chat shows the owner acting on it afterwards is checked by
   * the item-follow role (its 收尾 section) and closed as done with its reason. Both are undone from the item.
   */
  items: z
    .object({
      expiry: z.boolean().default(true),
      days: z
        .object({
          todo: z.number().int().min(1).max(365).default(14),
          decision: z.number().int().min(1).max(365).default(7),
          watch: z.number().int().min(1).max(365).default(7),
          waiting: z.number().int().min(1).max(365).default(14),
          reminder: z.number().int().min(1).max(365).default(1),
        })
        .default({ todo: 14, decision: 7, watch: 7, waiting: 14, reminder: 1 }),
      infer: z.boolean().default(true),
    })
    .default({ expiry: true, days: { todo: 14, decision: 7, watch: 7, waiting: 14, reminder: 1 }, infer: true }),
  longTasks: z.object({
    auto: z.object({
      studies: z.boolean().default(true), code: z.boolean().default(true), agentWork: z.boolean().default(true),
      minTasks: z.number().int().positive().default(6), minRounds: z.number().int().positive().default(3),
    }).prefault({}),
    supervisor: supervisorAiSchema.optional().describe("长任务跟进用的 AI"),
    checkMinutes: z.number().int().positive().default(40),
  }).prefault({}),
  studies: z.object({
    envs: z.array(z.object({
      id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/).refine((s) => s.toLowerCase() !== "local", "local 是内置环境"),
      name: z.string().trim().min(1).max(100), note: z.string().max(12000),
      ai: z.union([z.string().min(1), z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })]).optional(),
      thirdParty: z.boolean(),
      /** Trials in this environment go to this paired device of the owner's (studies/remote.ts); it runs them with its own AI. */
      peer: z.string().trim().min(1).max(80).optional(),
    })).default([]).superRefine((envs, ctx) => {
      const names = new Set(["local", "本机"]);
      for (const e of envs) {
        const keys = [...new Set([e.id.toLowerCase(), e.name.toLowerCase()])];
        if (keys.some((k) => names.has(k))) ctx.addIssue({ code: "custom", message: "执行环境的 id 和名字不能重名或占用本机" });
        keys.forEach((k) => names.add(k));
      }
    }),
  }).default(() => ({ envs: [] })),
  flows: z.object({
    commits: z.object({ enabled: z.boolean().default(true), quietMinutes: z.number().min(0).max(1440).default(30) }).default(() => ({ enabled: true, quietMinutes: 30 })),
    gateLadder: z.object({ enabled: z.boolean().default(true), after: z.number().int().min(1).max(1000).default(5) }).default(() => ({ enabled: true, after: 5 })),
    follow: z.object({
      enabled: z.boolean().default(true),
      quietMinutes: z.number().min(0).max(1440).default(20),
      maxMessages: z.number().int().min(1).max(1000).default(30),
      maxRunsPerDay: z.number().int().min(0).max(100000).default(12),
    }).default(() => ({ enabled: true, quietMinutes: 20, maxMessages: 30, maxRunsPerDay: 12 })),
    idleRounds: z.number().int().min(1).max(100).default(3),
    autoAdvance: z.number().int().min(1).max(20).default(3),
    staleDays: z.number().min(1).max(365).default(2),
  }).default(() => ({ commits: { enabled: true, quietMinutes: 30 }, autoAdvance: 3, staleDays: 2, idleRounds: 3, gateLadder: { enabled: true, after: 5 }, follow: { enabled: true, quietMinutes: 20, maxMessages: 30, maxRunsPerDay: 12 } })),
  /**
   * Work lines (items/lifecycle.ts): a line that looks done is watched `watchDays` (its 关注 still reads its
   * groups, its metrics are still taken) and ends by itself once nothing new came up in that time.
   */
  workLines: z.object({
    watchDays: z.number().int().min(1).max(60).default(14),
  }).default(() => ({ watchDays: 14 })),
  /**
   * The owner's work state (docs/v2/context/work-state.md): the nightly `work-state` job hands the role of
   * that name `days` of facts (chats the owner spoke in, documents, coding, items, meetings, asks)
   * and rewrites the page personal/state/work, then updates up to `people` person cards
   * (personal/people/*) of those with new messages. `inject`: a summary of up to `briefChars` goes
   * into the main assistant's turns, the patrol, the triage of 有人找你 and meeting summaries.
   */
  workState: z
    .object({
      days: z.number().int().min(3).max(60).default(21),
      people: z.number().int().min(0).max(50).default(8),
      briefChars: z.number().int().min(100).max(2000).default(500),
      inject: z.boolean().default(true),
    })
    .default({ days: 21, people: 8, briefChars: 500, inject: true }),
};
