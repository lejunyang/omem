/**
 * 主动删除在网页上怎么说（docs/v2/context/capture-privacy.md 第 4、11 节，src/context/erasure/）：看影响页的三块、
 * 删完以后到哪一步、还能反悔多久、清不掉的在哪。只有文字和分组，不和服务端说话。
 */
import type { EraseScope } from "../../../../../src/kernel/base/erase-scope.js";
import { fmt } from "../../../lib/time.js";

const fmtTime = (iso: string | null) => (iso ? fmt(iso, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");

export type Listed = { key: string; kind: string; id: string; title: string; spaceId: string | null; space: string; link: string | null; lines?: number; /** 别人采的一段聊天。 */ chat?: true };
export type Leftover = { what: "copies" | "sent" | "others" | "devices" | "backups" | "history" | "database" | "rewrite" | "stuck" | "sessions"; n: number; where: string };
/** `POST /api/erasures/preview` */
export type Impact = {
  targets: Listed[]; only: Listed[]; shared: Listed[]; traces: { kind: string; label: string; n: number }[];
  beyond: Leftover[]; apply: Listed[]; withdraw: Listed[]; needsReason: boolean;
};
export type ErasedItem = {
  kind: string; id: string; class: "target" | "only" | "shared" | "beyond"; spaceId: string | null; title: string | null;
  state: "hidden" | "masked" | "rewrite" | "rewriting" | "rewritten" | "stuck" | "erased" | "left" | "restored";
  runId: string | null; paragraphs: number[] | null; detail: { lines?: [number, number][]; item?: string };
};
/** `GET /api/erasures`；带 `items` 的是 `GET /api/erasures/:id`。 */
export type Erasure = {
  id: string; scope: EraseScope; reason: string | null; status: "hidden" | "erased" | "restored";
  /** 删的是什么：几份材料、几行聊天、只撤掉自己那份的几份、前几份的名字（擦掉以后只剩会话的）。 */
  what: { sources: number; lines: number; withdrawn: number; titles: string[] };
  hiddenAt: string; eraseAt: string; erasedAt: string | null; restoredAt: string | null; sweeping: boolean; canUndo: boolean;
  toRewrite: number; rewritten: number; stuck: number;
  receipt: { cleared?: Record<string, number>; found?: Record<string, number>; files?: number; beyond?: Leftover[]; /** 知识库的历史清理过了：哪天，改写了几个提交。 */ history?: { at: string; commits: number } };
  items?: ErasedItem[];
};
/** `GET /api/capture-blocks`：`n`，一次从一个会话里删掉的几条消息算一行；`hidden`，那次删除还能反悔。 */
export type Block = { id: string; kind: "chat" | "material" | "message"; ref: string; spaceId: string; sourceId: string | null; sourceKind: string | null; title: string | null; erasureId: string | null; createdAt: string; n: number; hidden: boolean };
/** 一份材料归不归这个人删（`GET /api/sources/:id` 的 `erase`，src/context/erasure/access.ts）。 */
export type EraseRight = "own" | "manage" | "shared" | "apply" | "none";

/** 申请删别人采的，提议的种类（src/context/erasure/request.ts）。 */
export const ERASE_KIND = "erase-request";
const KIND: Record<string, string> = {
  source: "材料", file: "附件", memory: "记忆", page: "Wiki 页", finding: "整理结果", profile: "画像", item: "事项", "item-event": "事项时间线", "item-change": "关键变化",
  "item-next": "下一步", "item-note": "事项更新", nomination: "知识更新建议", question: "未决问题", card: "复习卡片", answer: "助手的回答",
};
export const kindText = (kind: string) => KIND[kind] ?? "别的记录";

/** 按种类数一数，多的在前：“记忆 12、Wiki 页 3”。 */
export function countByKind(list: readonly { kind: string }[]): string {
  const n = new Map<string, number>();
  for (const x of list) n.set(x.kind, (n.get(x.kind) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${kindText(k)} ${c}`).join("、");
}

/** 取消勾选的那一条，留下来的是什么。`block`：它在哪一块。 */
export function staysAs(block: "targets" | "only" | "shared", kind: string): string {
  if (block === "targets") return "这份留着，由它写出来的也不动";
  if (block === "only") return kind === "memory" ? "这条记忆照旧，助手以后还会用到，只是引用的原文打不开了" : kind === "page" ? "这一页照旧，还写着从这里来的内容，引用的原文打不开了" : "这一条照旧，还写着从这里来的内容";
  return kind === "page" ? "这一页不重写，还写着从这里来的那几段" : "这一条不改，还写着从这里来的那部分";
}
/** “会去掉这份依据再写的”里的一条，之后会怎样。 */
export const rewrittenAs = (kind: string) =>
  kind === "page" ? "引用它的那几段先遮住，擦掉以后按剩下的依据重写" : kind === "memory" ? "去掉照抄的原文，擦掉以后按剩下的依据更正，写不出就停用"
    : kind === "item" ? "引用去掉，“现状”等下一次重新写" : kind === "answer" ? "去掉照抄的原文，回答留着" : "引用它的那部分去掉，别的留着";

/** 清不掉的：是什么、在哪（服务端写好的）、他能做什么。 */
export function leftover(b: Leftover, owner: boolean): { title: string; where: string; how: string } {
  const [title, how] = ({
    copies: [`别人自己采的 ${b.n} 份`, ""],
    sent: [`已经发出去的 ${b.n} 条消息`, "要收回就到飞书里把那条消息撤回。"],
    others: [`写在别人那里的 ${b.n} 处`, ""],
    devices: [`另外 ${b.n} 台设备和备份目录`, "不用你做什么。"],
    backups: [`${b.n} 个旧的整库副本`, owner ? "在 omem 那台机器上删掉这些目录。" : "由 omem 的主人删。"],
    history: ["知识库的历史文件", owner ? "在 omem 那台机器上运行 omem erase-history，看得到还有哪些，个人空间的可以清掉。" : "不用你做什么。"],
    database: ["数据库文件里腾出来的空页", owner ? "想马上清掉，在 omem 那台机器上运行 omem db vacuum。" : "不用你做什么。"],
    sessions: ["AI 后端自己保存的会话", "不用你做什么。"],
    rewrite: [`${b.n} 处等着重写`, "不想等可以点“现在就重写”。"],
    stuck: [`${b.n} 处没写好`, ""],
  } satisfies Record<Leftover["what"], [string, string]>)[b.what];
  return { title, where: b.where, how };
}

const count = (n: number, unit: string) => (n ? `${n} ${unit}` : "");
/** 这次要删的范围，一句话。`title`：只有一份材料或一个会话时它叫什么。 */
export function scopeText(s: EraseScope, title?: string): string {
  const it = title ? `「${title}」` : "";
  if (s.kind === "person") return `和“${s.person}”有关的：和他的私聊整段删，群里只删他说的和提到他的`;
  if (s.kind === "period") return `${fmtTime(s.from)} 到 ${fmtTime(s.to)}，${s.chat ? `${it || "这个会话"}里的消息` : "采集到你个人空间的全部内容"}`;
  if (s.kind === "messages") return `${it || "一个会话"}里选中的 ${s.messages.length} 条消息`;
  if (s.kind === "chat") return `${it || "整个会话"}：连同以前按月存的历史和里面发的文件`;
  const n = new Set(s.sources.map((x) => x.id)).size, partly = s.sources.some((x) => x.from);
  return n === 1 ? `${it || "一份材料"}${partly ? "里选中的几条" : ""}` : `选中的 ${n} 份材料${partly ? "，聊天只删选中的那几条" : ""}`;
}
/** 范围说的是哪一份：只有一份材料、或一个会话里的，才有。 */
export function scopeSource(s: EraseScope): string | null {
  if (s.kind === "sources") return new Set(s.sources.map((x) => x.id)).size === 1 ? s.sources[0].id : null;
  return s.kind === "period" ? s.chat ?? null : s.kind === "person" ? null : s.source;
}

/** 一次删除叫什么：先用名字，擦掉以后没有名字的用范围说。 */
export function erasureTitle(e: Pick<Erasure, "what" | "scope">): string {
  const { titles, sources, lines, withdrawn } = e.what, more = sources + withdrawn - titles.length;
  if (e.scope.kind === "person") return `和“${e.scope.person}”有关的${count(sources, "份材料")}`;
  if (titles.length) return `${titles.map((t) => `「${t}」`).join("、")}${more > 0 ? `等 ${sources + withdrawn} 份` : ""}${lines ? `里的 ${lines} 条` : ""}`;
  if (e.scope.kind === "period") return `${fmtTime(e.scope.from)} 到 ${fmtTime(e.scope.to)} 采集的`;
  return sources ? `${sources} 份材料` : `撤掉你自己采的 ${withdrawn} 份`;
}

const MINUTE = 60_000;
/** 还能反悔多久，到分钟；过了时间是空的。 */
export function timeLeft(until: string, now: number): string {
  const ms = Date.parse(until) - now;
  if (ms <= 0) return "";
  const m = Math.floor(ms / MINUTE), h = Math.floor(m / 60);
  return m < 1 ? "不到 1 分钟" : h ? `${h} 小时${m % 60 ? ` ${m % 60} 分` : ""}` : `${m} 分钟`;
}

export type Stage = { text: string; tone: "" | "ok" | "warn" | "accent" };
/** 现在到哪一步。 */
export function stageOf(e: Pick<Erasure, "status" | "canUndo" | "eraseAt" | "sweeping" | "toRewrite" | "stuck">, now: number): Stage {
  if (e.status === "restored") return { text: "已经反悔，都恢复了", tone: "" };
  if (e.status === "hidden") {
    const left = e.canUndo ? timeLeft(e.eraseAt, now) : "";
    return left ? { text: `已经读不到了，还能反悔 ${left}`, tone: "accent" } : { text: "正在擦", tone: "accent" };
  }
  if (e.stuck) return { text: `擦掉了，有 ${e.stuck} 处没写好，要你看`, tone: "warn" };
  if (e.toRewrite) return { text: `擦掉了，还有 ${e.toRewrite} 处等着重写`, tone: "accent" };
  return { text: "删完了", tone: "ok" };
}
/** 三步各到哪了：先读不到，再擦掉，最后重写。 */
export function stepsOf(e: Pick<Erasure, "status" | "eraseAt" | "erasedAt" | "hiddenAt" | "toRewrite" | "rewritten" | "stuck">): { label: string; state: "done" | "now" | "wait" | "stuck"; note: string }[] {
  const wiped = e.status === "erased", left = e.toRewrite + e.stuck, all = left + e.rewritten;
  return [
    { label: "读不到了", state: "done", note: fmtTime(e.hiddenAt) },
    { label: "擦掉原文", state: wiped ? "done" : "now", note: wiped ? fmtTime(e.erasedAt) : `${fmtTime(e.eraseAt)} 开始` },
    { label: "重写", state: !wiped ? "wait" : e.stuck ? "stuck" : left ? "now" : "done", note: !wiped ? "擦掉以后" : !all ? "没有要重写的" : left ? `${e.rewritten} / ${all} 处写好` : `${all} 处都写好了` },
  ];
}
/** 知识库的历史清理过没有。 */
export const historyText = (h: { at: string; commits: number }) => `知识库的历史文件 ${fmtTime(h.at)} 也清理过了${h.commits ? `，改写了 ${h.commits} 个提交` : "，里面没有这次删的内容"}。`;
/** 停下的那一页是哪几段：0 是标题或摘要。 */
export const paragraphsText = (n: readonly number[]) => [...(n.includes(0) ? ["标题或摘要"] : []), ...(n.some((x) => x) ? [`第 ${n.filter((x) => x).join("、")} 段`] : [])].join("和");

/** “不再采集”的一行是什么。 */
export function blockText(b: Pick<Block, "kind" | "sourceKind" | "title" | "n">): { name: string; what: string } {
  const gone = !b.title || b.title === "已删除的材料";
  if (b.kind === "message") return { name: gone ? "一个会话" : b.title!, what: `里面的 ${b.n} 条消息` };
  if (b.kind === "chat") return { name: gone ? "一个会话" : b.title!, what: "整个会话" };
  const what = b.sourceKind === "event" ? "一个日程" : b.sourceKind === "meeting" ? "一份妙记" : b.sourceKind === "chat" ? "会话的一段历史" : b.sourceKind === "web" ? "一个网页" : "一篇文档";
  return { name: gone ? "名字已经跟着删掉了" : b.title!, what };
}

/** 选中的几条消息要删的范围：渠道逐条存着的按消息，别的按行（连着的并成一段）。 */
export function pickedScope(source: string, picked: readonly { id: string; line: number; stored: boolean }[]): EraseScope {
  if (picked.every((m) => m.stored)) return { kind: "messages", source, messages: picked.map((m) => m.id) };
  const spans: { from: number; to: number }[] = [];
  for (const n of picked.map((m) => m.line).sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last && n <= last.to + 1) last.to = n;
    else spans.push({ from: n, to: n });
  }
  return { kind: "sources", sources: spans.map((s) => ({ id: source, ...s })) };
}
/** omem 自己的产物（代码索引、运行的产出、对话的存档）没有整理出别的东西，也没人引用时，直接删就行，不用先看影响。 */
export const deletesAtOnce = (s: { kind: string }, citedBy: readonly unknown[]) => ["code", "work", "activity", "conversation"].includes(s.kind) && !citedBy.length;
