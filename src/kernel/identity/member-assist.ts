import { resolveSetting, selfAssistSchema } from "../config/setting-levels.ts";
import type { App } from "../../core/app.ts";
import { configSchema, memberAssistOverride, memberAssistValues, saveConfig, type MemberAssist, type MemberAssistOverride } from "../../core/config.ts";
import { findUser, OWNER, updateUser, type UserSettings } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";

/**
 * What the owner turns on for the members' assistants (docs/v2/context/team-work.md 第 1、2 节): one structure in
 * `members.assist`, a default for every member and an override per member. Only the owner changes it.
 *
 * - `routine`, `uses`, `perDay`: the routine work on a member's own lines and whose AI it runs on
 *   (items/member-routine.ts). They spend money and need permissions: the owner's alone.
 * - `listen`: the member's own 关注. The owner's alone too.
 * - `skills`: the member's own skills, in their own runs only (agents/personal-skills.ts). The owner's alone too.
 * - `today` (+ `todayAt`): their morning card (items/today.ts); `push`: item notices the assistant starts
 *   by itself reach their Feishu (core/item-push.ts); `flowReview`: a notice with the review when a flow
 *   on one of their items ends (loops/flows/review.ts).
 *
 * A member may switch `push` and `today` for themselves (`users.settings.assist`): their choice goes over
 * the owner's default, but not over an override the owner set to off for them.
 */
/** How the account sources read on pages and in reasons. */
export const ACCOUNT_USE_LABEL = { own: "成员自己的账号", shared: "共享的 AI", owner: "本人的账号" } as const;

export const SELF_KEYS = selfAssistSchema.pick({ push: true, today: true }).keyof().options;
/** 只由成员自己定的，不经实例主人：不来问进度的时段，问进度能不能在群里 @ 他，能不能用他的身份把机器人拉进需求群，每天最多直接提醒他几条。 */
const ownKeys = ["quietStart", "quietEnd", "groupAsk", "joinGroups", "noticesPerDay"] as const;
export type SelfKey = (typeof SELF_KEYS)[number];
export type SelfAssist = NonNullable<UserSettings["assist"]>;

const cleaned = (o: MemberAssistOverride) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as MemberAssistOverride;

/** What the owner gives this member: the default, with the override for them on top. */
export function ownerAssist(app: App, userId: string): MemberAssist {
  const a = app.config.members.assist;
  return { ...a.defaults, ...cleaned(a.people[userId] ?? {}) };
}

/** The member's own choices for what they may switch themselves. */
export async function selfAssist(app: App, userId: string): Promise<SelfAssist> {
  const s = (await findUser(app, userId))?.settings.assist ?? {};
  return Object.fromEntries([
    ...SELF_KEYS.filter(k => typeof s[k] === "boolean").map(k => [k, s[k]]),
    ...ownKeys.filter(k => s[k] !== undefined).map(k => [k, s[k]]),
  ]);
}

/** Whether the owner's override for this member says off: then the member cannot turn it on. */
export const ownerSaysOff = (app: App, userId: string, key: SelfKey) => app.config.members.assist.people[userId]?.[key] === false;

/**
 * Whether `push` / `today` is on for the person. The owner's own: `notify.itemPush.owner` and
 * `notify.today.enabled`. A member's: their own choice, else what the owner gives them; off whatever
 * they chose when the owner's override for them is off.
 */
export async function assistOn(app: App, userId: string, key: SelfKey): Promise<boolean> {
  if (userId === OWNER) return key === "push" ? app.config.notify.itemPush.owner : app.config.notify.today?.enabled !== false;
  if (ownerSaysOff(app, userId, key)) return false;
  return resolveSetting(`members.assist.${key}`, ownerAssist(app, userId)[key], { personal: (await selfAssist(app, userId))[key] }).value;
}

/** When the person's morning card goes: HH:mm in the owner's time zone. */
export function todayAtFor(app: App, userId: string) {
  const own = app.config.notify.today?.at ?? "09:30";
  return userId === OWNER ? own : ownerAssist(app, userId).todayAt ?? own;
}

/** Whether a member's flow reviews reach them (the owner's own are kept as before, without a notice). */
export const flowReviewOn = (app: App, userId: string) => userId !== OWNER && ownerAssist(app, userId).flowReview;

async function save(app: App, change: (assist: { defaults: MemberAssist; people: Record<string, MemberAssistOverride> }) => void) {
  const next = configSchema.parse(structuredClone(app.config));
  change(next.members.assist);
  const saved = await saveConfig(configSchema.parse(next), app.home, (candidate) => candidate);
  Object.assign(app.config, saved);
  return app.config.members.assist;
}

export type AssistPatch = { defaults?: Partial<Record<keyof MemberAssist, unknown>>; people?: Record<string, Partial<Record<keyof MemberAssist, unknown>> | null> };

/**
 * The owner changes the defaults or the overrides of some members. A key set to null in an override
 * goes back to the default; a person set to null loses their override.
 */
export async function setAssist(app: App, patch: AssistPatch) {
  const defaults = patch.defaults ? memberAssistValues.partial().safeParse(patch.defaults) : null;
  if (defaults && !defaults.success) throw new HttpError(400, `成员的助手设置格式有误：${defaults.error.issues.map((i) => i.message).join("；")}`);
  const people: [string, MemberAssistOverride | null, string[]][] = [];
  for (const [id, raw] of Object.entries(patch.people ?? {})) {
    const u = await findUser(app, id);
    if (!u || u.role === "owner") throw new HttpError(404, `没有这个成员：${id}`);
    if (raw === null) { people.push([id, null, []]); continue; }
    const clear = Object.entries(raw).filter(([, v]) => v === null).map(([k]) => k);
    const set = memberAssistOverride.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null)));
    if (!set.success) throw new HttpError(400, `成员的助手设置格式有误：${set.error.issues.map((i) => i.message).join("；")}`);
    people.push([id, cleaned(set.data), clear]);
  }
  return save(app, (a) => {
    if (defaults?.success) Object.assign(a.defaults, cleaned(defaults.data as MemberAssistOverride));
    for (const [id, set, clear] of people) {
      if (!set) { delete a.people[id]; continue; }
      const next: Record<string, unknown> = { ...(a.people[id] ?? {}), ...set };
      for (const k of clear) delete next[k];
      if (Object.keys(next).length) a.people[id] = next as MemberAssistOverride;
      else delete a.people[id];
    }
  });
}

/** 成员设置自己的推送、每日事项卡，团队线问进度的时段、能不能在群里 @ 他，能不能用他的身份拉机器人进需求群，每天最多直接提醒几条。null 恢复默认。 */
export async function setSelfAssist(app: App, userId: string, patch: { [K in keyof SelfAssist]?: SelfAssist[K] | null }) {
  if (userId === OWNER) throw new HttpError(400, "本人的推送和“今天”在 设置 → 通知与打扰 里改");
  const u = await findUser(app, userId);
  if (!u) throw new HttpError(404, "没有这个人");
  if (!selfAssistSchema.safeParse(patch).success) throw new HttpError(400, "只可设置自己的推送、每日事项卡，团队线问进度的时段、能不能在群里 @，能不能用自己的身份拉机器人进需求群，和每天最多直接提醒几条");
  const next: SelfAssist = { ...await selfAssist(app, userId) };
  for (const k of SELF_KEYS) {
    const v = patch[k];
    if (v === undefined) continue;
    if (v === true && ownerSaysOff(app, userId, k)) throw new HttpError(409, k === "push" ? "本人给你关掉了推到飞书，打不开" : "本人给你关掉了每天的事项卡，打不开");
    if (v === null) delete next[k];
    else next[k] = v;
  }
  for (const k of ownKeys) {
    if (patch[k] === null) delete next[k];
    else if (patch[k] !== undefined) Object.assign(next, { [k]: patch[k] });
  }
  await updateUser(app, userId, { settings: { assist: Object.keys(next).length ? next : undefined } });
  return selfAssist(app, userId);
}
