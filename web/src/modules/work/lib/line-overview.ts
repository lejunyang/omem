/**
 * 共同的线的近况 (GET /api/work/lines/:id/overview, src/context/items/members/line-overview.ts): each
 * person's counts, who waits on whom, the open items in the server's order, the items no group is
 * linked to, and — only when asking for progress is on — the last seven days of asking.
 */
export type OverviewPerson = { userId: string; name: string; open: number; stalled: number; waiting: number; dueSoon: number; closedThisWeek: number };
export type OverviewItem = {
  id: string; title: string; ownerId: string; status: string; kind: string; dueAt: string | null; waitingOn: string | null;
  lastProgressAt: string; stalledDays: number; blockedBy: string | null;
  /** 先后关系上还在等的几件，各等了几个工作日。 */
  waitsFor?: { id: string; title: string; days: number }[];
};
/** `itemIds`: the ones the reader may open; `hidden`: how many more. */
export type OverviewWait = { from: string; to: string; itemIds: string[]; hidden?: number };
export type OverviewAsks = { asked: number; answered: number; unanswered: number; noChat: number };
export type LineOverview = {
  line: { id: string; title: string; ownerId: string; spaceId: string };
  people: OverviewPerson[]; items: OverviewItem[]; waits: OverviewWait[]; noChat: string[]; more: boolean; generatedAt: string;
  /** Open items counted in `people` whose content the reader may not see. */
  hidden: number;
  asks?: OverviewAsks;
  signals?: OverviewSignals;
};

/** 哪几件上有提醒（团队跟踪的插件和团队标准给的），按事项。 */
export type OverviewSignals = Record<string, import("../../tracking/lib/signals").Signal[]>;

/** The columns of the per-person table, in order; `loud` ones stand out when not zero. */
export const COUNT_COLUMNS: { key: Exclude<keyof OverviewPerson, "userId" | "name">; label: string; loud?: boolean }[] = [
  { key: "open", label: "未结" },
  { key: "stalled", label: "卡住", loud: true },
  { key: "waiting", label: "在等别人" },
  { key: "dueSoon", label: "快到期", loud: true },
  { key: "closedThisWeek", label: "本周关闭" },
];

/** Whom an item waits on, in words: a person on the line by name, else what was written. */
export function waitText(item: OverviewItem, names: Map<string, string>) {
  if (item.blockedBy) return names.get(item.blockedBy) ?? "别人";
  if (!item.waitingOn) return "";
  return item.waitingOn.startsWith("user:") ? names.get(item.waitingOn.slice(5)) ?? "别人" : item.waitingOn;
}
