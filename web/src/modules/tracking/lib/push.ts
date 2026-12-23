/**
 * 推送和推进（src/context/items/tracking/push/）：设置改了什么说成一句话，发过的每一条后来怎么样了。
 */
export type Switch = "status" | "change" | "nudge";
export type PostKind = Switch | "hello";
export type Push = {
  status: { on: boolean; days: string[]; at: string }; change: { on: boolean; signals: string[] }; nudge: { on: boolean; signals: string[] }; confirm: "owner" | "managers";
};
/** 只写要改的几项。 */
export type PushPatch = { status?: Partial<Push["status"]>; change?: Partial<Push["change"]>; nudge?: Partial<Push["nudge"]>; confirm?: Push["confirm"] };
export type Direct = { kind: PostKind; chatId: string; chat: string | null; by: string; at: string };
/** `elsewhere`：开着、可是归别的设备发的；`progress`：每天问进度开没开，它跟着推进一起先给人看。 */
export type Pushing = { elsewhere: Switch[]; connected: boolean; managers: string[]; direct: Direct[]; progress: boolean };

export type SentPost = {
  id: string; kind: PostKind; chat: string | null; who: string | null; text: string | null; state: "sent" | "dropped" | "lapsed" | "failed"; reason: string | null;
  at: string; by: string | null; direct: boolean; edited: boolean; reply: string | null; disliked: boolean; recalled: boolean; stuck: string | null;
};
export type Posts = {
  /** 还没答的卡，和飞书上的是同一条提问；不归他确认时是空的，`waiting` 仍写有几条。 */
  asks: string[]; waiting: number; waitsFor: string | null; recent: SentPost[];
  stuck: { item: { id: string; title: string; canOpen: boolean }; who: string; why: string }[];
};

export const KIND: Record<PostKind, string> = { status: "整体状态", change: "重要变化", nudge: "推进", hello: "进群后的第一句" };
export const TIMES = Array.from({ length: 18 }, (_, i) => `${10 + Math.floor(i / 2)}:${i % 2 ? "30" : "00"}`);

/** 谁定的、发没发出去。 */
export function doneText(p: SentPost) {
  if (p.state === "sent") return p.direct ? `直接发的，${p.by}同意过` : `${p.by}${p.edited ? "改过字" : "看过"}，发了`;
  if (p.state === "dropped") return `${p.by}说不发`;
  if (p.state === "lapsed") return `没发：${p.reason}`;
  return `${p.by ? `${p.by}点了发，` : ""}没发出去：${p.reason}`;
}
/** 发出去以后怎么样；还没有人理的也写明。 */
export function afterText(p: SentPost) {
  if (p.state !== "sent") return "";
  return [p.reply && `${p.reply}回应了`, p.disliked && "有人回了负面表情", p.recalled && "被撤回了", p.stuck && `后来没更新成：${p.stuck}`].filter(Boolean).join("，") || "还没有人回应";
}

const DAY: Record<string, string> = { mon: "周一", tue: "周二", wed: "周三", thu: "周四", fri: "周五", sat: "周六", sun: "周日" };
export const daysText = (days: string[]) => Object.keys(DAY).filter(d => days.includes(d)).map(d => DAY[d]).join("、");
/** 一次修改改了什么；`signal` 是提醒叫什么。 */
export function pushText(before: Push, after: Push, signal: (key: string) => string) {
  const parts: string[] = [];
  for (const k of ["status", "change", "nudge"] as const) if (before[k].on !== after[k].on) parts.push(`${after[k].on ? "打开" : "关掉"}${KIND[k]}`);
  if (daysText(before.status.days) !== daysText(after.status.days) || before.status.at !== after.status.at) parts.push(`整体状态${daysText(after.status.days)} ${after.status.at} 发`);
  for (const [k, where] of [["change", "发到推送群"], ["nudge", "在需求群里找人"]] as const) {
    const plus = after[k].signals.filter(s => !before[k].signals.includes(s)), minus = before[k].signals.filter(s => !after[k].signals.includes(s));
    if (plus.length) parts.push(`${plus.map(s => `“${signal(s)}”`).join("、")}${where}`);
    if (minus.length) parts.push(`${minus.map(s => `“${signal(s)}”`).join("、")}不再${where}`);
  }
  if (before.confirm !== after.confirm) parts.push(after.confirm === "owner" ? "由主人确认" : "交给空间管理者确认");
  return `推送：${parts.join("，")}`;
}
