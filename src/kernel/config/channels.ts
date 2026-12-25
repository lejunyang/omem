import { z } from "zod";

/** Feishu emoji_type names by what they say about an answer (checked against real events; `feedback.emoji`). */
export const DEFAULT_FEEDBACK_EMOJI = {
  positive: ["THUMBSUP", "APPLAUSE", "PRAISE", "AWESOMEN", "FINGERHEART", "HEART", "MUSCLE", "Fire", "HUNDRED", "100", "LGTM"],
  negative: ["ThumbsDown", "CrossMark", "FACEPALM", "SPEECHLESS", "WHAT", "DIZZY", "ERROR"],
  ack: ["OK", "DONE", "Get", "CheckMark", "JIAYI", "OnIt", "Yes"],
};

export const capturePolicy = z.enum(["ingest", "involved", "store", "skip"]);
export type CapturePolicy = z.infer<typeof capturePolicy>;

export const RULE_FIRST_LOOKS_PER_DAY = 30;

const outletSetting = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/),
  minUrgency: z.enum(["later", "normal", "urgent"]).default("later"),
  askKinds: z.array(z.string().min(1).max(100)).max(64).default(["question"]),
}).strict();
export const outletSettings = z.array(outletSetting).max(64).refine(xs => new Set(xs.map(x => x.id)).size === xs.length, "出口重复");

export const channelsFields = {
  telegram: z
    .object({
      enabled: z.boolean().default(false),
      tokenEnv: z.string().default("OMEM_TELEGRAM_TOKEN"),
      ownerChatId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
    })
    .default({ enabled: false, tokenEnv: "OMEM_TELEGRAM_TOKEN", defaultSpace: "personal" }),
  /**
   * 有人找你 (src/loops/mentions/mentions.ts, docs/v2/loops/mentions.md): someone @-ing the owner in a group, or
   * writing to them one-to-one (`p2p`), on any chat channel — for what no rule took. Free checks first
   * (after `delayMinutes`: read, reacted, answered, or a watch already on it); then one small judgement
   * (the mention-triage role, on the decision model; `noDecision` without one): ignore, a short
   * reminder, or handle — the main assistant (or an Agent 档案) reads up and tells the owner, the short
   * reminder going out when it fails or runs past `timeoutMinutes`. `guidance`: the owner's words for
   * the triage. `perDay`: triages and handlings a day, past which the short reminder goes out.
   * `firstLook` (帮你回复, docs/v2/loops/first-look.md): before a handling, the fast first look (role first-look,
   * the cheap tier) tries to answer within its budget. An answer reaches the owner as the reminder with the
   * reply drafted under it, a question for the owner as a reminder, nothing to say as nothing; only what it
   * cannot answer goes on to the handling, with what it found. It counts as the handling it may replace.
   * `reply.<channel>`: whether the handler may answer the asker there — off, a draft the owner sends
   * with one click, or auto (only when the triage also found it can move on alone). On Feishu a private
   * chat is answered in a group of the owner, them and the bot (`p2pVia: group`) or as the owner, signed
   * (`signedVia`: lark-cli, or Doubao where the tenant keeps lark-cli from sending private messages).
   */
  mentions: z
    .object({
      enabled: z.boolean().default(true),
      p2p: z.boolean().default(true),
      delayMinutes: z.number().int().min(0).max(240).default(3),
      /** Which of the owner's own signals mean they have it already: read, an emoji reaction, a reply after it. */
      skipWhen: z.object({ read: z.boolean().default(true), reacted: z.boolean().default(true), replied: z.boolean().default(true) }).default({ read: true, reacted: true, replied: true }),
      timeoutMinutes: z.number().int().min(1).max(60).default(10),
      guidance: z.string().max(4000).default(""),
      noDecision: z.enum(["general", "notify", "handle"]).default("general"),
      perDay: z.object({ triage: z.number().int().min(0).max(1000).default(80), handle: z.number().int().min(0).max(10000).default(1000) }).default({ triage: 80, handle: 1000 }),
      // An object turns on the same first look as true, with the selected probes and card action.
      firstLook: z.union([z.boolean(), z.object({
        probes: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
        canContinue: z.boolean().default(false),
      }).strict()]).default(false),
      /** Where the reminder of a group mention goes: that group, as a card only the owner sees (falls back to the private chat when it cannot be sent there), or the private chat with the bot. */
      to: z.enum(["ephemeral", "dm"]).default("ephemeral"),
      reply: z
        .object({
          lark: z
            .object({
              group: z.enum(["off", "draft", "auto"]).default("off"),
              p2p: z.enum(["off", "draft", "auto"]).default("off"),
              p2pVia: z.enum(["group", "signed"]).default("group"),
              /** `signed` goes out as the owner through lark-cli, or through a one-off Doubao session where lark-cli may not send (channels/doubao-send.ts). */
              signedVia: z.enum(["lark-cli", "doubao"]).default("lark-cli"),
            })
            .default({ group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" }),
          /**
           * After this many drafts in a row sent exactly as drafted (per kind of chat), the owner is asked
           * once whether such replies may go out by themselves (mentions/reply-ladder.ts); 0: never asked.
           * Absent = 10.
           */
          promoteAfter: z.number().int().min(0).max(100).optional(),
        })
        .default({ lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } }),
      /**
       * The members' own 有人找你 (kernel/runs/mention-settings.ts): whether they may turn it on for themselves,
       * and the most each of them gets in a day. What they set for themselves never goes past it. Owner only.
       */
      members: z.object({
        allow: z.boolean().default(false),
        perDay: z.object({ triage: z.number().int().min(0).max(1000).default(30), handle: z.number().int().min(0).max(1000).default(10) }).default({ triage: 30, handle: 10 }),
      }).default({ allow: false, perDay: { triage: 30, handle: 10 } }),
    })
    .default({ enabled: true, p2p: true, delayMinutes: 3, skipWhen: { read: true, reacted: true, replied: true }, timeoutMinutes: 10, guidance: "", noDecision: "general", perDay: { triage: 80, handle: 1000 }, firstLook: false, to: "ephemeral", reply: { lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } }, members: { allow: false, perDay: { triage: 30, handle: 10 } } }),
  /**
   * When omem may push to chat channels. Defaults:
   * - quiet hours: nothing outside urgent/overdue 22:00–09:00 local;
   * - onlyUnread: when the triggering Feishu message is known to be read by the owner, skip it;
   * - firstNudgeDelayMinutes: grace period for a normal, non-overdue item's first
   *   nudge — give the owner time to handle it in their own rhythm; urgent/overdue/scheduled bypass.
   */
  notify: z
    .object({
      outlets: z.record(z.string(), outletSettings).default({}),
      outletAskGrants: z.record(z.string(), z.record(z.string(), z.array(z.string()))).default({}),
      onlyUnread: z.boolean().default(true),
      learnFromReactions: z.boolean().default(true),
      firstNudgeDelayMinutes: z.number().int().min(0).default(30),
      quietStart: z.number().int().min(0).max(23).default(22),
      quietEnd: z.number().int().min(0).max(23).default(9),
      /** When what was sent as `later` (nothing to do now: finished background work, reports) goes out together, HH:mm on the server's clock; empty = at once, like normal ones. */
      laterTimes: z.array(z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/)).max(12).default(["09:30", "13:30", "18:30"]),
      /** 每人每天直接推送的条数，到数以后的并进下一次汇总（kernel/asks/daily/limit.ts 写着哪些不算）。0 不限。 */
      perDay: z.number().int().min(0).max(1000).default(40),
      /**
       * One card in the morning (items/today.ts): the lines' next steps, what waits on the owner, what the
       * night's work proposed. Off: the next-step card, the item digest and the nightly line proposals go out
       * on their own, at their own times. `at` is HH:mm in `timezone`.
       */
      today: z.object({ enabled: z.boolean().default(true), at: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/).default("09:30") }).default({ enabled: true, at: "09:30" }),
      /**
       * Item notices the assistant starts by itself (整理, the patrol, an item's follow-up and wrap-up,
       * flows, the item digest; core/item-push.ts): whether they reach the owner's own Feishu. Off: kept on
       * the web list only. The members' switch is `members.assist` (`push`); a file from before keeps its
       * `members` / `people` there (moveOldSettings). Owner only.
       */
      itemPush: z.object({ owner: z.boolean().default(true) }).default(() => ({ owner: true })),
    })
    .default(() => ({ outlets: {}, outletAskGrants: {}, onlyUnread: true, learnFromReactions: true, firstNudgeDelayMinutes: 30, quietStart: 22, quietEnd: 9, laterTimes: ["09:30", "13:30", "18:30"], perDay: 40, today: { enabled: true, at: "09:30" }, itemPush: { owner: true } })),
  /**
   * The fast path (docs/v2/loops/first-look.md): where a first look's message goes when a rule action or a
   * 关注 does not say — the triggering chat, the owning user's private chat with the bot, or a card in
   * the group only that user sees (falls back to the private chat when it cannot be sent).
   */
  firstLook: z
    .object({
      to: z.enum(["chat", "dm", "ephemeral"]).default("dm"),
      ladder: z.enum(["legacy", "shared"]).default("shared"),
      perDay: z.object({
        quick: z.number().int().nonnegative().nullable().default(null),
        deep: z.number().int().nonnegative().nullable().default(null),
      }).prefault({}),
      situationFollowup: z.boolean().default(false),
      ruleCanContinue: z.boolean().default(true),
      watchCanContinue: z.boolean().default(true),
      rulePerDay: z.number().int().nonnegative().default(RULE_FIRST_LOOKS_PER_DAY),
      situationCanContinue: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Reactions on what the bots sent (src/adapters/channels/lark/cards/lark-feedback.ts). Feishu emoji_type names, matched
   * without case; anything not listed is neutral. Acknowledgements (OK, DONE, +1…) say "received", not
   * "good": they are kept apart and do not count as quality.
   */
  feedback: z
    .object({
      emoji: z
        .object({
          positive: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.positive),
          negative: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.negative),
          ack: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.ack),
        })
        .default(DEFAULT_FEEDBACK_EMOJI),
    })
    .default({ emoji: DEFAULT_FEEDBACK_EMOJI }),
  /** OneBot v11 forward WebSocket: QQ (NapCat / LLOneBot / Lagrange) and compatible WeChat bridges. */
  onebot: z
    .object({
      enabled: z.boolean().default(false),
      name: z.string().default("QQ"),
      url: z.string().optional(),
      tokenEnv: z.string().optional(),
      ownerUserId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
      groupSpaces: z.record(z.string(), z.string()).default({}),
    })
    .default({ enabled: false, name: "QQ", defaultSpace: "personal", groupSpaces: {} }),
};
