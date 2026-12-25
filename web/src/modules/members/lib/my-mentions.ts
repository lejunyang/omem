/** GET / PUT /api/mentions/mine (src/kernel/runs/mention-settings.ts): a member's own 有人找你. PUT takes any of `values`; null goes back to the default. */
export type ReplyMode = "off" | "draft" | "auto";
export type MentionPrefs = {
  enabled: boolean; p2p: boolean; delayMinutes: number;
  "skipWhen.reacted": boolean; "skipWhen.replied": boolean;
  guidance: string; "perDay.triage": number; "perDay.handle": number;
  to: "ephemeral" | "dm"; "reply.group": ReplyMode; "reply.promoteAfter": number;
};
export type MyMentions = {
  /** Whether the owner lets members use it, and the most each gets in a day. */
  allow: boolean;
  limits: { triage: number; handle: number };
  values: MentionPrefs;
  defaults: MentionPrefs;
  own: (keyof MentionPrefs)[];
  today: { triage: number; handle: number };
  /** What does not work for them, and why. */
  unavailable: { lark?: string; p2p?: string; read: string; replyP2p: string };
  /** Why no AI can look into it for them now; null when one can. */
  ai: string | null;
  replies: { samples: number; drafts: number; sent: number; edited: number; dropped: number; rests: { group?: { until: string; why: string } } };
};

export const TO: { value: MentionPrefs["to"]; label: string }[] = [{ value: "ephemeral", label: "原来的群，只有我看得到" }, { value: "dm", label: "和机器人的私聊" }];
export const REPLY: { value: ReplyMode; label: string }[] = [{ value: "off", label: "只提醒我" }, { value: "draft", label: "草稿" }, { value: "auto", label: "自动" }];

/** A value in words, for “默认是…”. */
export function shownAs(key: keyof MentionPrefs, value: MentionPrefs[keyof MentionPrefs]): string {
  if (typeof value === "boolean") return value ? "开" : "关";
  if (key === "to") return `“${TO.find((o) => o.value === value)!.label}”`;
  if (key === "reply.group") return `“${REPLY.find((o) => o.value === value)!.label}”`;
  if (typeof value === "number") return key === "delayMinutes" ? ` ${value} 分钟` : ` ${value} 次`;
  return value ? "另一段说明" : "空的";
}
