import { z } from "zod";
import { PERSONAL_SCENES, type PersonalScene } from "../asks/decision-scenes.ts";
import { sessionOthersSchema, type SessionOthers } from "./conversation.ts";
import type { MemberAssist } from "./work.ts";

export type SettingLevel = "instance" | "space" | "personal";
const instance = ["instance"] as const;
const personal = ["instance", "personal"] as const;
const all = ["instance", "space", "personal"] as const;

/**
 * 有人找你里每个人自己能定的（kernel/runs/mention-settings.ts）。用哪种判断、查多久、怎么回私聊这些只有全局一份；
 * 已读没有列：机器人看不到成员读没读。
 */
export const mentionPrefFields = {
  enabled: z.boolean(),
  p2p: z.boolean(),
  delayMinutes: z.number().int().min(0).max(240),
  "skipWhen.reacted": z.boolean(),
  "skipWhen.replied": z.boolean(),
  guidance: z.string().trim().max(4000),
  "perDay.triage": z.number().int().min(0).max(1000),
  "perDay.handle": z.number().int().min(0).max(1000),
  to: z.enum(["ephemeral", "dm"]),
  "reply.group": z.enum(["off", "draft", "auto"]),
  "reply.promoteAfter": z.number().int().min(0).max(100),
} as const;
export type MentionPrefKey = keyof typeof mentionPrefFields;
export type MentionPrefs = { [K in MentionPrefKey]: z.infer<typeof mentionPrefFields[K]> };

type Values = { "sessions.others": SessionOthers } & {
  [K in keyof MemberAssist as `members.assist.${K}`]: MemberAssist[K]
} & { [K in MentionPrefKey as `mentions.${K}`]: MentionPrefs[K] } & { [K in PersonalScene as `ai.decision.thresholds.${K}`]: number };

/** 判断的门槛按人的那几个场景（名单在 asks/decision-scenes.ts 的 `personal`）。 */
const thresholdLevels = Object.fromEntries(PERSONAL_SCENES.map((scene) => [`ai.decision.thresholds.${scene}`, personal])) as unknown as
  { [K in PersonalScene as `ai.decision.thresholds.${K}`]: typeof personal };

/** Other configuration stays at the instance. A per-member limit set by an administrator
 * is part of the instance policy, not a preference the member can change. */
export const settingLevels = {
  "sessions.others": all,
  "members.assist.push": personal,
  "members.assist.today": personal,
  "members.assist.routine": instance,
  "members.assist.uses": instance,
  "members.assist.perDay": instance,
  "members.assist.listen": instance,
  "members.assist.skills": instance,
  "members.assist.todayAt": instance,
  "members.assist.flowReview": instance,
  "mentions.enabled": personal,
  "mentions.p2p": personal,
  "mentions.delayMinutes": personal,
  "mentions.skipWhen.reacted": personal,
  "mentions.skipWhen.replied": personal,
  "mentions.guidance": personal,
  "mentions.perDay.triage": personal,
  "mentions.perDay.handle": personal,
  "mentions.to": personal,
  "mentions.reply.group": personal,
  "mentions.reply.promoteAfter": personal,
  ...thresholdLevels,
} as const satisfies Record<keyof Values, readonly SettingLevel[]>;

type At<L extends SettingLevel> = {
  [K in keyof Values]: L extends typeof settingLevels[K][number] ? K : never
}[keyof Values];

/** Null removes a preference. False is an explicit choice. */
export function resolveSetting<K extends keyof Values>(key: K, base: Values[K],
  overrides: { [L in "space" | "personal"]?: L extends typeof settingLevels[K][number] ? Values[K] | null : never } = {},
): { value: Values[K]; level: SettingLevel } {
  const levels: readonly SettingLevel[] = settingLevels[key];
  for (const level of ["personal", "space"] as const) {
    const value = overrides[level];
    if (levels.includes(level) && value != null) return { value, level };
  }
  return { value: base, level: "instance" };
}

// Keep the existing keys in users.settings and the wire format of /api/me/assist.
type AssistKey<K> = K extends `members.assist.${infer Name}` ? Name : never;
export const selfAssistSchema = z.strictObject({
  push: z.boolean().nullable().optional(),
  today: z.boolean().nullable().optional(),
} satisfies Record<AssistKey<At<"personal">>, z.ZodType>).extend({
  quietStart: z.number().int().min(0).max(23).nullable().optional(),
  quietEnd: z.number().int().min(0).max(23).nullable().optional(),
  groupAsk: z.boolean().nullable().optional(),
  joinGroups: z.boolean().nullable().optional(),
  noticesPerDay: z.number().int().min(0).max(1000).nullable().optional(),
});

/** 一个人改自己的“有人找你”（PUT /api/mentions/mine）：null 是改回默认。 */
export const selfMentionSchema = z.strictObject(Object.fromEntries(
  Object.entries(mentionPrefFields).map(([key, field]) => [key, field.nullable().optional()])) as { [K in MentionPrefKey]: z.ZodOptional<z.ZodNullable<typeof mentionPrefFields[K]>> });

/** 一次判断有多大把握才照做，全局的和每个人自己的是同一个范围。 */
export const thresholdField = z.number().min(0.5).max(0.99);

/** 成员改自己的门槛（PUT /api/ai/decision/thresholds/mine）：只收按人的场景，null 是改回默认。 */
export const selfThresholdSchema = z.strictObject(Object.fromEntries(
  PERSONAL_SCENES.map((scene) => [scene, thresholdField.nullable().optional()])) as { [K in PersonalScene]: z.ZodOptional<z.ZodNullable<typeof thresholdField>> });

export const spaceSettings = {
  sessionOthers: { key: "sessions.others", schema: sessionOthersSchema.nullable() },
} as const satisfies Record<string, { key: At<"space">; schema: z.ZodType }>;

export function spaceSessionOthers(settings?: Record<string, unknown>) {
  return spaceSettings.sessionOthers.schema.safeParse(settings?.sessionOthers).data ?? null;
}
