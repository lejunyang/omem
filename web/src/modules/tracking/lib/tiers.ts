/**
 * 需求级别（docs/v2/loops/team-tracking.md 3.1）在设置页上怎么读、怎么改：每级的几件事换成人话，固定条件和
 * 一行一条的编辑互转，改了什么说成一句话。条件的写法和服务端一样（src/kernel/base/conditions.ts）。
 */
type Leaf = { field: string; op: string; value: string | boolean | string[] };
export type Condition = Leaf | { all: Condition[] } | { any: Condition[] } | { not: Condition };
export type Tier = {
  id: string; label: string; hint: string; flow: string; split: "none" | "stages" | "line"; create: string[];
  confirm: "requester" | "owner" | "both"; follow: "light" | "normal" | "full"; when?: Condition;
};
/** `list` 是用着的那份插件清单，团队改过以后回去也是回到它；`fields` 是读到的单子上有的字段。 */
export type Levels = {
  from: "team" | "plugin" | "builtin"; list: string | null; lists: { key: string; label: string }[]; tiers: Tier[];
  kinds: { kind: string; label: string; create: boolean }[]; fields: string[];
};
export const FEWEST = 2, MOST = 6;

// ------------------------------------------------------------------ 每级的几件事

export const SPLIT: { value: Tier["split"]; label: string }[] = [
  { value: "none", label: "不拆，一件跟到底" }, { value: "stages", label: "按阶段分给不同的人" }, { value: "line", label: "拆成多件，挂在一条共同的线下" },
];
export const CONFIRM: { value: Tier["confirm"]; label: string }[] = [
  { value: "requester", label: "提出的人" }, { value: "owner", label: "负责人" }, { value: "both", label: "提出的人和负责人都要" },
];
export const FOLLOW: { value: Tier["follow"]; label: string }[] = [
  { value: "light", label: "松：整体状态里只算个数" }, { value: "normal", label: "中：整体状态里占一行" }, { value: "full", label: "紧：整体状态里单独一块" },
];
/** 每一级要回答的几件事，页面上的叫法。 */
export const ASKS = { flow: "走哪份流程", split: "拆不拆", create: "替提出人建哪些单", confirm: "受理时谁点头", follow: "跟得多紧" } as const;

const labelOf = <T>(options: { value: T; label: string }[], value: T) => options.find(o => o.value === value)!.label;
export type FactNames = { flow(id: string): string; kind(kind: string): string };
export const tierFacts = (t: Tier, n: FactNames) => [
  { ask: ASKS.flow, text: n.flow(t.flow) },
  { ask: ASKS.split, text: labelOf(SPLIT, t.split) },
  { ask: ASKS.create, text: t.create.map(n.kind).join("、") || "不建" },
  { ask: ASKS.confirm, text: labelOf(CONFIRM, t.confirm) },
  { ask: ASKS.follow, text: labelOf(FOLLOW, t.follow) },
];

// ------------------------------------------------------------------ 固定条件

/** 单子上的某个字段：`ticket.field.<字段名>`。 */
export const TICKET_FIELD = "ticket.field.";
export const FIELDS = [
  { value: "title", label: "标题" }, { value: "detail", label: "说明" }, { value: "source", label: "来源" }, { value: "repos", label: "涉及几个仓库" },
  { value: "ticket.status", label: "外部单子的状态" },
];
/** 怎么比；`!` 开头的是反过来。能选的在 `howsOf`，其余的只读着显示。 */
const HOW: Record<string, string> = {
  contains: "包含", "!contains": "不包含", equals: "是", "!equals": "不是", in: "是其中之一", "!in": "都不是", startsWith: "开头是", "!startsWith": "开头不是",
  endsWith: "结尾是", "!endsWith": "结尾不是", matches: "匹配正则", "!matches": "不匹配正则", gte: "不少于", "!gte": "少于", lte: "不多于", "!lte": "多于",
};
const NUMBERS = ["gte", "lte", "equals"], TEXTS = ["contains", "!contains", "equals", "!equals", "in", "!in", "startsWith", "endsWith", "matches"];
export const howsOf = (field: string) => (field === "repos" ? NUMBERS : field.startsWith(TICKET_FIELD) ? [...TEXTS, "gte", "lte"] : TEXTS);
export const howLabel = (how: string) => HOW[how];

/** 编辑里的一行。`how` 是 `in` 时 `value` 是用顿号隔开的几个词。 */
export type Row = { field: string; how: string; value: string };
const SEPARATORS = /[,，、]/;
const words = (value: string) => value.split(SEPARATORS).map(w => w.trim()).filter(Boolean);
const opOf = (how: string) => how.replace("!", "");

function leafRow(c: Condition): Row | null {
  const leaf = "not" in c ? c.not : c;
  if (!("field" in leaf)) return null;
  const how = `${"not" in c ? "!" : ""}${leaf.op}`, values = leaf.op === "in" && Array.isArray(leaf.value) ? leaf.value : [leaf.value];
  if (!howsOf(leaf.field).includes(how) || values.some(v => typeof v !== "string" || (leaf.op === "in" && SEPARATORS.test(v)))) return null;
  return { field: leaf.field, how, value: values.join("、") };
}
/** 能画成一行一条的条件；嵌套更深、写法更特别的是 null，页面只读着显示，存的时候原样留下。 */
export function conditionRows(when: Condition | undefined): { mode: "all" | "any"; rows: Row[] } | null {
  if (!when) return { mode: "all", rows: [] };
  const mode = "any" in when ? "any" : "all";
  const rows = ("all" in when ? when.all : "any" in when ? when.any : [when]).map(leafRow);
  return rows.every(r => r !== null) ? { mode, rows } : null;
}
export function rowsCondition(mode: "all" | "any", rows: Row[]): Condition | undefined {
  const list = rows.map((r): Condition => {
    const leaf: Leaf = { field: r.field, op: opOf(r.how), value: opOf(r.how) === "in" ? words(r.value) : r.value.trim() };
    return r.how.startsWith("!") ? { not: leaf } : leaf;
  });
  return list.length > 1 ? (mode === "all" ? { all: list } : { any: list }) : list[0];
}

/** 一行哪里没写好：空的条件会对上所有单子，写错的永远对不上，都不能存。 */
function rowProblem(r: Row) {
  if (r.field === TICKET_FIELD) return "有一条条件没写是单子上的哪个字段";
  if (!(opOf(r.how) === "in" ? words(r.value).length : r.value.trim())) return "有一条条件没写完";
  if ((r.field === "repos" || r.how === "gte" || r.how === "lte") && !Number.isFinite(Number(r.value))) return `“${howLabel(r.how)}”后面要写数字`;
  if (r.how === "matches") try { new RegExp(r.value); } catch { return `“${howLabel(r.how)}”后面的写法不对`; }
  return "";
}

const fieldName = (field: string) => (field.startsWith(TICKET_FIELD) ? `单子上的“${field.slice(TICKET_FIELD.length)}”` : FIELDS.find(f => f.value === field)?.label ?? field);
/** 一句话读出来，嵌套的加括号。 */
export function conditionText(c: Condition, inner = false): string {
  if ("all" in c || "any" in c) {
    const text = ("all" in c ? c.all : c.any).map(x => conditionText(x, true)).join("all" in c ? "，并且" : "，或者");
    return inner ? `（${text}）` : text;
  }
  const leaf = "not" in c ? c.not : c, not = "not" in c;
  if (!("field" in leaf)) return `下面这些不成立${"not" in leaf ? `（${conditionText(leaf)}）` : conditionText(leaf, true)}`;
  const name = fieldName(leaf.field);
  if (leaf.op === "is") return `${name}${(leaf.value === true || leaf.value === "true") !== not ? "有内容" : "没有内容"}`;
  const how = HOW[`${not ? "!" : ""}${leaf.op}`], value = [leaf.value].flat();
  if (leaf.field === "repos") return `涉及的仓库${how} ${value.join("、")} 个`;
  const said = value.map(v => `“${v}”`).join("");
  return value.length > 1 || leaf.op === "in" ? `${name}${leaf.op === "in" ? (not ? "不是" : "是") : how}${said}${not ? "里的任何一个" : "其中之一"}` : `${name}${how}${said}`;
}

// ------------------------------------------------------------------ 改清单

/** 正在改的一级。`rows` 是 null 时条件画不成一行一条，照 `when` 原样存。 */
export type Draft = Tier & { mode: "all" | "any"; rows: Row[] | null };
export const draftOf = (t: Tier): Draft => ({ ...t, create: [...t.create], ...(conditionRows(t.when) ?? { mode: "all", rows: null }) });
export function tierOf(d: Draft): Tier {
  const { mode, rows, when: asWritten, ...t } = d, when = rows ? rowsCondition(mode, rows) : asWritten;
  return { ...t, label: t.label.trim(), hint: t.hint.trim(), ...(when ? { when } : {}) };
}
/** 事项上记着级别的编号：新加的用随机的，不会和以前去掉的那一级撞上。 */
export function newTierId(taken: string[]): string {
  const id = `level-${Math.random().toString(36).slice(2, 10)}`;
  return taken.includes(id) ? newTierId(taken) : id;
}
/** 这一级哪里没写好，写在它旁边；空串是没问题。 */
export function tierProblem(d: Draft, all: Draft[]) {
  const name = d.label.trim();
  if (!name) return "还没起名字";
  if (all.some(x => x.id !== d.id && x.label.trim() === name)) return `有两级都叫“${name}”`;
  if (!d.hint.trim()) return "还没写什么样的需求算这一级";
  return (d.rows ?? []).map(rowProblem).find(Boolean) ?? "";
}

// ------------------------------------------------------------------ 改了什么

const PARTS: [keyof Tier, string][] = [["hint", "说明"], ["flow", ASKS.flow], ["split", ASKS.split], ["create", ASKS.create], ["confirm", ASKS.confirm], ["follow", ASKS.follow], ["when", "什么情况直接算"]];
const quoted = (tiers: Tier[]) => tiers.map(t => `“${t.label}”`).join("、");
/** 团队的级别清单改了什么，一句话；null 是没有团队自己的，用插件或自带的。 */
export function tiersText(before: Tier[] | null, after: Tier[] | null) {
  if (!after) return "级别不用团队自己改的了，回到插件或自带的那份";
  if (!before) return `级别改成团队自己的 ${after.length} 级：${after.map(t => t.label).join("、")}`;
  const has = (list: Tier[], t: Tier) => list.some(x => x.id === t.id);
  const added = after.filter(t => !has(before, t)), gone = before.filter(t => !has(after, t)), kept = after.filter(t => has(before, t));
  const out = [added.length && `加了${quoted(added)}`, gone.length && `去掉${quoted(gone)}`].filter(x => !!x);
  for (const t of kept) {
    const old = before.find(x => x.id === t.id)!, parts = PARTS.filter(([k]) => JSON.stringify(old[k]) !== JSON.stringify(t[k])).map(([, label]) => label);
    if (old.label !== t.label) out.push(`“${old.label}”改叫“${t.label}”`);
    if (parts.length) out.push(`“${t.label}”改了${parts.join("、")}`);
  }
  if (kept.map(t => t.id).join() !== before.filter(t => has(after, t)).map(t => t.id).join()) out.push("调了先后");
  return `级别：${out.join("；")}`;
}
