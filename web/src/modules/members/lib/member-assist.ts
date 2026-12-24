import type { Routine } from "../../work/lib/routine.js";

/**
 * 成员的助手 (`members.assist`, src/kernel/identity/member-assist.ts): what the owner turns on for the members —
 * defaults for all of them and, per member, what is set apart. Pure: the labels and sentences the
 * settings card, a member's row under 设置 → 成员 and the account page share.
 */
export type AccountUse = "own" | "shared" | "owner";
export type Assist = { routine: boolean; uses: AccountUse[]; perDay: number; listen: boolean; skills: boolean; today: boolean; todayAt: string | null; flowReview: boolean; push: boolean };
export type AssistOverride = Partial<Assist>;
export type SelfSwitch = { on: boolean; locked: boolean; lark: boolean };
/** GET /api/me/assist, GET /api/members/:id/assist (the latter with `defaults` and `ownerTodayAt`). */
export type AssistView = {
  override: AssistOverride;
  effective: Assist;
  /** The member's own choices; for 团队线问进度: `quietStart` / `quietEnd` (0–23), when it does not come to ask them, and `groupAsk` false, not with an @ in a group. `joinGroups`: the bot may be brought into their requirements' groups as them. */
  self: { push?: boolean; today?: boolean; quietStart?: number; quietEnd?: number; groupAsk?: boolean; joinGroups?: boolean; noticesPerDay?: number };
  push: SelfSwitch;
  today: SelfSwitch & { at: string };
  routine: Routine;
  /** How many reminders a day may be pushed to a person who set no number (`notify.perDay`). */
  noticesPerDay: number;
  defaults?: Assist;
  ownerTodayAt?: string;
};
export type MembersAssist = { defaults: Assist; people: Record<string, AssistOverride>; ownerTodayAt: string; members: (AssistView & { id: string; name: string })[] };

export const USES: AccountUse[] = ["own", "shared", "owner"];
export const USE_LABEL: Record<AccountUse, string> = { own: "成员自己的账号", shared: "共享的 AI", owner: "本人的账号" };
export const USE_HINT: Record<AccountUse, string> = {
  own: "他自己登录的 AI 账号，这台机器要能把他的运行隔开",
  shared: "不按人登录的后端，比如团队的 API key、云端后端；花的是团队的钱",
  owner: "借你的登录，和成员对话借用的规则一样：你的额度充足、出借设置允许才借",
};

/** The switches that are on or off, by name, in the order the card lists them. */
export const SWITCHES = ["routine", "today", "flowReview", "push", "listen", "skills"] as const;
export type SwitchKey = (typeof SWITCHES)[number];
export const SWITCH_LABEL: Record<SwitchKey, string> = { routine: "例行推进", today: "每天的事项卡", flowReview: "流程回顾", push: "推到飞书", listen: "观察", skills: "自己的技能" };

export const usesText = (uses: AccountUse[]) => uses.map((u) => USE_LABEL[u]).join(" → ");

/** A member's row: follow the default, or set apart on / off. */
export type Choice = "default" | "on" | "off";
export function choiceOf(override: AssistOverride, key: SwitchKey): Choice {
  const v = override[key];
  return v === undefined ? "default" : v ? "on" : "off";
}
export function choiceOptions(defaults: Assist, key: SwitchKey): { value: Choice; label: string }[] {
  return [
    { value: "default", label: `跟默认（${defaults[key] ? "开" : "关"}）` },
    { value: "on", label: "开" },
    { value: "off", label: "关" },
  ];
}
/** What a member's row sends for one switch: null clears it back to the default. */
export const choicePatch = (key: SwitchKey, v: Choice): AssistOverride | Record<string, null> => ({ [key]: v === "default" ? null : v === "on" });

/** The items set apart for a member, for the line on their row. */
export function overrideSummary(o: AssistOverride) {
  const parts: string[] = [];
  for (const k of SWITCHES) if (o[k] !== undefined) parts.push(`${SWITCH_LABEL[k]}${o[k] ? "开" : "关"}`);
  if (o.uses) parts.push(`用${usesText(o.uses)}`);
  if (o.perDay !== undefined) parts.push(`每天最多 ${o.perDay} 次`);
  if (o.todayAt !== undefined) parts.push(o.todayAt ? `事项卡 ${o.todayAt} 发` : "事项卡跟你的时间");
  return parts.join("，");
}

/** Move one source a place earlier; the first stays. */
export function earlier(uses: AccountUse[], use: AccountUse): AccountUse[] {
  const i = uses.indexOf(use);
  if (i <= 0) return uses;
  const next = [...uses];
  [next[i - 1], next[i]] = [next[i], next[i - 1]];
  return next;
}

/** The sentence under a switch the member may turn off themselves (the account page); `owner`: how the owner is called to them. */
export function selfHint(key: "push" | "today", v: AssistView, owner = "主人") {
  const s = v[key];
  if (s.locked) return `${owner}给你关了，这里打不开`;
  const fromSelf = v.self[key] !== undefined;
  const whose = fromSelf ? "你自己设的" : s.on ? `${owner}给你开的` : `${owner}没给你开`;
  if (key === "push") {
    if (!s.on) return `${whose}：助手自己发起的事项提醒只记在网页的通知里`;
    return s.lark ? `${whose}：助手自己发起的事项提醒推到你的飞书私聊` : `${whose}，但你还没绑定飞书：推不出去，只记在网页的通知里`;
  }
  if (!s.on) return `${whose}：要定的下一步和快到期的事只在工作页看`;
  return s.lark ? `${whose}：每天 ${v.today.at} 机器人私聊你一张卡` : `${whose}，但你还没绑定飞书：每天的卡只在工作页看`;
}
