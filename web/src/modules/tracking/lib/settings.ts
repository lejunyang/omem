/**
 * 团队跟踪的设置（`GET /api/tracking/:space`，src/context/items/tracking/http.ts）：看板分列怎么改，
 * 每次修改怎么说成一句话、怎么撤回。分列里记的是阶段的 id；按接口写进来的分组名照样认。级别在 ./tiers.ts。
 */
import { pushText, type Push, type Pushing } from "./push.js";
import { standardsText, type SignalOptions, type Standards } from "./signals.js";
import { tiersText, type Levels, type Tier } from "./tiers.js";

export type BoardColumn = { name: string; stages: string[] };
export type KnownStage = { id: string; label: string; group: string | null; kind: string; kindLabel: string; workflow: string | null; column: string; count: number };
type People = Record<string, Record<string, string>>;
/** 流程里写的角色现在是谁：一个人，或按星期轮。 */
export type Role = { id: string; label: string; who: string | Partial<Record<string, string>> };
export const WEEK = [["mon", "周一"], ["tue", "周二"], ["wed", "周三"], ["thu", "周四"], ["fri", "周五"], ["sat", "周六"], ["sun", "周日"]].map(([id, label]) => ({ id, label }));
export type Pmo = { mode: "off" | "observe" | "assist"; tickets?: boolean; conversations?: string[]; revision?: string };
type FlowBlock = { pmo?: Pmo | null; roles?: Role[] | null; autoFlow?: boolean | null };
/** `asOwner`：能不能用主人的身份拉，只有他自己能改。 */
type Join = { enabled: boolean; perDay: number; asOwner: boolean };
type Block = FlowBlock & { columns?: BoardColumn[]; people?: People; report?: { chatId: string | null }; join?: Join; tiers?: Tier[] | null; tierList?: string | null; standards?: Standards; push?: Push };
type SourceState = { provider: string; target: string; readBy: string; enabled: boolean };
export type Change = { id: number; at: string; by: { id: string; name: string }; undoable: boolean } & (
  { kind: "settings"; before: Block; after: Block } | { kind: "source"; before: SourceState | null; after: SourceState });
export type Named = { id: string; name: string };
export type Source = { id: string; provider: string; label: string; target: string; enabled: boolean; readBy: Named; setBy: Named; problem: string | null; items: number; syncedAt: string | null };
export type Provider = { id: string; label: string; targetHint: string | null; readers: Named[] };
/** 机器人进过的一个群，最后一次怎么样；看不到的群没有名字，打不开的事项只有外部单子的标题。 */
export type Joined = {
  at: string; group: string | null; who: Named; result: "joined" | "pending" | "failed"; error: string | null;
  item: { id: string; title: string | null; canOpen: boolean; line: boolean } | null;
};
export type Settings = FlowBlock & {
  pmoState?: { here: boolean; ready: boolean; enabled: boolean };
  columns: BoardColumn[]; people: People; report: { chatId: string | null }; join: Join; joins: Joined[]; sources: Source[]; providers: Provider[]; members: Named[];
  unmatched: { plugin: string; id: string; name: string; email: string | null; items: number }[];
  assigned: { plugin: string; id: string; name: string; user: Named }[];
  stages: KnownStage[]; changes: Change[]; levels: Levels; standards: Standards; signals: SignalOptions;
  push: Push; pushing: Pushing;
};
export type ReportChats = { choices: Named[]; current: { id: string; state: "ok" | "hidden" | "gone" } | null } | null;

type StageRef = Pick<KnownStage, "id" | "group">;
/** 阶段现在归哪一列，和服务端一样：先看 id，再看分组。-1 是没归列。 */
export function columnIndex(columns: BoardColumn[], s: StageRef) {
  const byId = columns.findIndex(c => c.stages.includes(s.id));
  return byId >= 0 ? byId : columns.findIndex(c => !!s.group && c.stages.includes(s.group));
}
/** 把一个阶段放进第 `to` 列（-1 是不归列）。原来靠分组归进去的，同组别的阶段照旧留在那一列。 */
export function placeStage(columns: BoardColumn[], stages: StageRef[], stage: StageRef, to: number): BoardColumn[] {
  const byGroup = to < 0 ? columns.findIndex(c => !!stage.group && c.stages.includes(stage.group)) : -1;
  return columns.map((c, i) => {
    const kept = c.stages.filter(id => id !== stage.id && !(i === byGroup && id === stage.group));
    const rest = i === byGroup ? stages.filter(s => s.group === stage.group && s.id !== stage.id && columnIndex(columns, s) === i).map(s => s.id) : [];
    return { ...c, stages: [...new Set([...kept, ...rest, ...(i === to ? [stage.id] : [])])] };
  });
}
/** 第一次改分列时的起点：现在页面上按插件分组显示的那几列。 */
export function startColumns(stages: KnownStage[]): BoardColumn[] {
  const names = [...new Set(stages.map(s => s.column))].slice(0, 20);
  // 两套流程里同一个 id 是同一个阶段，归先出现的那一列。
  const taken = new Set<string>();
  return names.map(name => ({ name: name.slice(0, 40), stages: stages.filter(s => s.column === name && !taken.has(s.id) && taken.add(s.id)).map(s => s.id) }));
}
/** 阶段按“哪种单子、哪套流程”分组。 */
export function stageGroups(stages: KnownStage[]) {
  const groups = new Map<string, KnownStage[]>();
  for (const s of stages) {
    const title = [s.kindLabel, s.workflow].filter(Boolean).join(" · ");
    groups.set(title, [...(groups.get(title) ?? []), s]);
  }
  return [...groups].map(([title, list]) => ({ title, stages: list }));
}

export type Names = { stage(id: string): string; member(id: string): string; chat(id: string): string; source(provider: string): string; tierList(key: string): string; signal(key: string): string };
const quoted = (names: string[]) => names.map(n => `“${n}”`).join("、");
function columnsText(before: BoardColumn[], after: BoardColumn[], n: Names) {
  if (!before.length) return `看板分成 ${after.length} 列：${after.map(c => c.name).join("、")}`;
  if (!after.length) return "看板改回按插件的分组";
  const out: string[] = [], old = (name: string) => before.find(c => c.name === name);
  const added = after.filter(c => !old(c.name)), gone = before.filter(c => !after.some(x => x.name === c.name));
  // 一去一来、装的阶段一样，就是改名。
  const renamed = added.flatMap(c => { const from = gone.find(g => c.stages.length && g.stages.join() === c.stages.join()); return from ? [{ from, to: c }] : []; });
  for (const r of renamed) out.push(`“${r.from.name}”改叫“${r.to.name}”`);
  const plus = added.filter(c => !renamed.some(r => r.to === c)), minus = gone.filter(c => !renamed.some(r => r.from === c));
  if (plus.length) out.push(`加了${quoted(plus.map(c => c.name))}`);
  if (minus.length) out.push(`去掉${quoted(minus.map(c => c.name))}`);
  for (const c of after) {
    const more = c.stages.filter(id => !(old(c.name) ?? c).stages.includes(id));
    if (more.length) out.push(`${more.map(n.stage).join("、")}放进“${c.name}”`);
  }
  const placed = new Set(after.flatMap(c => c.stages)), dropped = before.filter(c => !minus.includes(c)).flatMap(c => c.stages).filter(id => !placed.has(id));
  if (dropped.length) out.push(`${dropped.map(n.stage).join("、")}不归列了`);
  return `看板：${out.join("；") || "调了先后"}`;
}
function peopleText(before: People, after: People, n: Names) {
  const flat = (p: People) => new Map(Object.entries(p).flatMap(([plugin, a]) => Object.entries(a).map(([id, user]) => [`${plugin} ${id}`, user] as const)));
  const old = flat(before), now = flat(after), account = (key: string) => key.slice(key.indexOf(" ") + 1);
  const set = [...now].filter(([key, user]) => old.get(key) !== user).map(([key, user]) => `${account(key)} 是${n.member(user)}`);
  return `人的对应：${[...set, ...[...old.keys()].filter(key => !now.has(key)).map(key => `${account(key)} 不再指定`)].join("；")}`;
}
function joinChange(before: Join | undefined, after: Join) {
  const parts = [before?.enabled !== after.enabled && (after.enabled ? "打开自动进需求群" : "关掉自动进需求群"), before && before.perDay !== after.perDay && `每天最多进 ${after.perDay} 个群`,
    !!before?.asOwner !== after.asOwner && (after.asOwner ? "允许用主人的身份拉机器人" : "不再用主人的身份拉机器人")];
  return parts.filter(Boolean).join("，");
}
export const joinText = (j: Joined) => ({ joined: "进去了", pending: "等群管理员批准", failed: `没进去：${j.error}` })[j.result];
const roleWho = (r: Role, n: Names) => (typeof r.who === "string" ? n.member(r.who) : WEEK.filter(d => (r.who as Record<string, string>)[d.id]).map(d => `${d.label}${n.member((r.who as Record<string, string>)[d.id])}`).join("、") || "没排人");
function rolesText(before: Role[], after: Role[], n: Names) {
  const old = new Map(before.map(r => [r.id, r]));
  const set = after.filter(r => JSON.stringify(old.get(r.id)) !== JSON.stringify(r)).map(r => `${r.label}是${roleWho(r, n)}`);
  return `流程里的角色：${[...set, ...before.filter(r => !after.some(x => x.id === r.id)).map(r => `去掉${r.label}`)].join("；")}`;
}
/** 一次修改改了什么，一句话。 */
export function changeText(c: Change, n: Names) {
  if (c.kind === "source") {
    const { before, after } = c, what = `${n.source(after.provider)}「${after.target}」`;
    if (!before) return `加了来源 ${what}，用${n.member(after.readBy)}的登录读`;
    if (before.enabled !== after.enabled) return `${after.enabled ? "重新启用" : "停用"}来源 ${what}`;
    return `来源 ${what} 改用${n.member(after.readBy)}的登录读`;
  }
  const { before, after } = c;
  return [
    after.columns && columnsText(before.columns ?? [], after.columns, n),
    after.people && peopleText(before.people ?? {}, after.people, n),
    after.roles !== undefined && rolesText(before.roles ?? [], after.roles ?? [], n),
    after.pmo !== undefined && (!after.pmo || after.pmo.mode === "off" ? "关闭需求受理" : after.pmo.mode === "observe"
      ? "需求受理改为观察" : `在这台设备上协助受理需求（${after.pmo.conversations?.length ? `限 ${after.pmo.conversations.length} 个会话` : "本空间"}，${after.pmo.tickets ? "可确认后建单" : "仅本地办理"}）`),
    after.autoFlow !== undefined && (after.autoFlow ? "定级以后自己开始流程" : "定级以后不再自己开始流程"),
    after.report && (after.report.chatId ? `推送到${n.chat(after.report.chatId)}` : "不再指定推送到哪个群"),
    after.standards && standardsText(before.standards ?? { own: [], off: [] }, after.standards, n.signal),
    after.join && joinChange(before.join, after.join),
    after.push && pushText(before.push!, after.push, n.signal),
    after.tiers !== undefined && tiersText(before.tiers ?? null, after.tiers),
    after.tierList !== undefined && (after.tierList ? `级别清单选用${n.tierList(after.tierList)}` : "级别清单不再指定用哪一份"),
  ].filter(Boolean).join("；");
}
/** 撤回：把改之前的样子照平常的接口写回去。加来源的撤回是停用它，读到的单子留着。 */
export const undoRequest = (c: Change) => (c.kind === "settings" ? { path: "", body: c.before } : { path: "/sources", body: c.before ?? { ...c.after, enabled: false } });
