import { z } from "zod";
import { sessionOthersSchema, type SessionOthers } from "./conversation.ts";
import type { MemberAssist } from "./work.ts";

export type SettingLevel = "instance" | "space" | "personal";
const instance = ["instance"] as const;
const personal = ["instance", "personal"] as const;
const all = ["instance", "space", "personal"] as const;

type Values = { "sessions.others": SessionOthers } & {
  [K in keyof MemberAssist as `members.assist.${K}`]: MemberAssist[K]
};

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
});

export const spaceSettings = {
  sessionOthers: { key: "sessions.others", schema: sessionOthersSchema.nullable() },
} as const satisfies Record<string, { key: At<"space">; schema: z.ZodType }>;

export function spaceSessionOthers(settings?: Record<string, unknown>) {
  return spaceSettings.sessionOthers.schema.safeParse(settings?.sessionOthers).data ?? null;
}
