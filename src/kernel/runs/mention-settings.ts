import type { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import { activeUser, findUser, updateUser } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { resolveSetting, type MentionPrefKey, type MentionPrefs } from "../config/setting-levels.ts";
import { audit, isOwner } from "../identity/permissions.ts";

/**
 * “有人找你”的设置按人取 (docs/v2/loops/mentions.md “每个人自己的”). The owner's are `mentions` in the settings, as
 * before. A member has a copy of the same shape: what they set for themselves (`users.settings.mentions`),
 * else a default. Most defaults are the owner's values; three are not, because the owner's say something about
 * the owner alone: the switch is off, the guidance is empty (the owner wrote theirs for themselves), and a
 * reply in a group is only drafted (nobody but the member lets the bot answer for them).
 *
 * The owner decides whether members may turn it on and the most each gets in a day (`mentions.members`).
 * What a member cannot have at all (their read state, an answer in a private chat) is off here whatever is
 * stored, so every reader sees the same.
 */
export type MentionSettings = Config["mentions"];

function memberDefaults(app: App): MentionPrefs {
  const m = app.config.mentions;
  return {
    enabled: false, p2p: m.p2p, delayMinutes: m.delayMinutes,
    "skipWhen.reacted": m.skipWhen.reacted, "skipWhen.replied": m.skipWhen.replied,
    guidance: "",
    "perDay.triage": m.members.perDay.triage, "perDay.handle": m.members.perDay.handle,
    to: m.to, "reply.group": "draft", "reply.promoteAfter": m.reply.promoteAfter ?? 10,
  };
}

/** A member's values now, which of them are their own, and what each goes back to. */
export async function memberMentions(app: App, userId: string) {
  const defaults = memberDefaults(app);
  const own: Partial<MentionPrefs> = (await findUser(app, userId))?.settings.mentions ?? {};
  const { perDay } = app.config.mentions.members;
  const pick = <K extends MentionPrefKey>(key: K) =>
    resolveSetting(`mentions.${key}`, defaults[key] as never, { personal: own[key] ?? null } as never).value as unknown as MentionPrefs[K];
  const values: MentionPrefs = {
    enabled: pick("enabled"), p2p: pick("p2p"), delayMinutes: pick("delayMinutes"),
    "skipWhen.reacted": pick("skipWhen.reacted"), "skipWhen.replied": pick("skipWhen.replied"),
    guidance: pick("guidance"),
    "perDay.triage": Math.min(pick("perDay.triage"), perDay.triage), "perDay.handle": Math.min(pick("perDay.handle"), perDay.handle),
    to: pick("to"), "reply.group": pick("reply.group"), "reply.promoteAfter": pick("reply.promoteAfter"),
  };
  return { values, defaults, own };
}

/** The settings of whoever this is done for: the owner's own, or this member's. */
export async function mentionSettings(app: App, userId: string): Promise<MentionSettings> {
  const base = app.config.mentions;
  if (await isOwner(app, userId)) return base;
  const { values: v } = await memberMentions(app, userId);
  return {
    ...base,
    enabled: base.members.allow && v.enabled && activeUser(await findUser(app, userId)),
    p2p: v.p2p,
    delayMinutes: v.delayMinutes,
    // The bot does not see whether a member has read a message.
    skipWhen: { read: false, reacted: v["skipWhen.reacted"], replied: v["skipWhen.replied"] },
    guidance: v.guidance,
    perDay: { triage: v["perDay.triage"], handle: v["perDay.handle"] },
    // The fast first look answers with the owner's probes: a member's goes straight to the assistant.
    firstLook: false,
    to: v.to,
    // A member is answered for by the bot alone: in a group it is in, never in their private chats.
    reply: { lark: { group: v["reply.group"], p2p: "off", p2pVia: "group", signedVia: "lark-cli" }, promoteAfter: v["reply.promoteAfter"] },
  };
}

/** A member changes their own; null goes back to the default. */
export async function setMemberMentions(app: App, userId: string, set: { [K in MentionPrefKey]?: MentionPrefs[K] | null }) {
  if (await isOwner(app, userId)) throw new HttpError(400, "本人的在 设置 → 代你回复 → 有人找你 里改");
  const user = await findUser(app, userId);
  if (!user) throw new HttpError(404, "没有这个人");
  const { allow, perDay } = app.config.mentions.members;
  if (set.enabled && !allow) throw new HttpError(409, "还没有开放给成员用，打不开");
  for (const kind of ["triage", "handle"] as const) {
    const n = set[`perDay.${kind}`];
    if (n != null && n > perDay[kind]) throw new HttpError(400, `每天最多 ${perDay[kind]} 次，不能设得更多`);
  }
  const next: Partial<MentionPrefs> = { ...user.settings.mentions };
  for (const [key, value] of Object.entries(set) as [MentionPrefKey, MentionPrefs[MentionPrefKey] | null | undefined][]) {
    if (value === null) delete next[key];
    else if (value !== undefined) Object.assign(next, { [key]: value });
  }
  await updateUser(app, userId, { settings: { mentions: Object.keys(next).length ? next : undefined } });
  // What they wrote for themselves stays out of the log everyone's changes go to.
  await audit(app, userId, "mentions.self", userId, { changed: Object.keys(set) });
}
