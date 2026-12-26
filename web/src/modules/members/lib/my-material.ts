/**
 * 账号页“采集设置”（docs/v2/context/capture-privacy.md 第 2、3、8 节）怎么读、怎么改：怎么处理、谁能看到的几档换成人话，
 * 规则的条件和一行一条的编辑互转。写法和服务端一样（src/kernel/identity/capture/rules.ts）。
 */
export type Collect = "skip" | "store" | "involved" | "ingest";
export type Scope = "private" | "mine" | "shared";
export type Kind = "group" | "topic" | "p2p" | "bot" | "doc" | "event" | "meeting";
export type ChatPolicy = "group" | "topic" | "p2p" | "bot" | "muted";
export type Read = "group" | "p2p" | "docs" | "calendar" | "minutes";
export type Field = "kind" | "target" | "peer" | "name" | "muted" | "external" | "offHours" | "text" | "sender" | "about";
type Leaf = { field: Field; op: "equals" | "in" | "contains" | "startsWith" | "endsWith" | "is"; value: string | boolean | string[]; names?: Record<string, string>; unsure?: "hold" };
export type Condition = Leaf | { all: Condition[] } | { any: Condition[] } | { not: Condition };
export type Rule = { id: string; name: string; conditions: Condition; collect: Collect | null; scope: Scope | null; enabled: boolean; says: string };
export type Setting = { kind: "chat" | "doc" | "wiki" | "folder" | "space"; target: string; name: string; url: string; collect: Collect | null; scope: Scope | null };
/** `GET /api/lark/my-capture`. `reads.host`：实例主人，读什么在 设置 → 采集 里定；成员的是自己的开关。 */
export type MyCapture = {
  settings: Setting[]; rules: Rule[]; /** 主人写给所有人的全局规则。 */ everyone: Rule[]; names: Record<string, string>; defaults: Record<ChatPolicy, Collect>; scopes: Record<Kind, Scope>;
  reads: { host: boolean; connected: boolean; expired: boolean; subscribed: boolean; granted: Read[]; on: Read[] };
  judge: JudgeView;
};
/** 判断一句话规则的模型。`goes`：内容会发到哪里，几个都可能用到时逐个写。 */
export type Judge = { key: string; label: string; goes: string[]; ready: boolean };
/** `options`：主人开放的几个，第一个是他定的；`chosen`：自己选过的；`off`：不过模型的会话，编号到名字。 */
export type JudgeView = { now: Judge; options: Judge[]; chosen: string | null; off: Record<string, string> };
/** `everyone`：是全局规则。 */
type Origin = { by: "setting" | "default" } | { by: "rule"; rule: string; name: string; everyone?: true };
export type Decided<T> = { value: T } & Origin;
export type MyChat = { chatId: string; name: string; kind: Kind; muted: boolean; external?: boolean; on: boolean; collect: Decided<Collect>; scope: Decided<Scope> };

export const COLLECT: { value: Collect; label: string; hint: string }[] = [
  { value: "skip", label: "不采集", hint: "不读，也不存" },
  { value: "store", label: "只保存", hint: "能搜到原文，不整理成记忆、事项和 Wiki" },
  { value: "involved", label: "与我有关才整理", hint: "都存下；有你说的话、@ 你、或你参与的话题时才整理" },
  { value: "ingest", label: "保存并整理", hint: "每批新内容都交给助手整理" },
];
/** 写全局规则时：管的是每个人自己那一份，不是写的人。 */
export const EVERYONE_COLLECT = COLLECT.map(o => (o.value === "involved" ? { ...o, hint: "都存下；有本人说的话、@ 本人、或本人参与的话题时才整理" } : o));
export const SCOPE: { value: Scope; label: string; hint: string }[] = [
  { value: "private", label: "仅私下", hint: "只有你能看；只在你和助手私聊、在网页里问时用，群里不用" },
  { value: "mine", label: "跟着我", hint: "你在哪里问助手都能用，包括群里；同事只有在飞书里本来就看得到的才查得到" },
  { value: "shared", label: "可以共享", hint: "讲团队业务的会移进团队空间，能看那个空间的人都能看" },
];
export const collectLabel = (c: Collect) => COLLECT.find(o => o.value === c)!.label;
export const scopeLabel = (s: Scope) => SCOPE.find(o => o.value === s)!.label;
export const KINDS: { value: Kind; label: string }[] = [
  { value: "group", label: "群" }, { value: "topic", label: "话题群" }, { value: "p2p", label: "和同事的单聊" }, { value: "bot", label: "机器人发来的通知" },
  { value: "doc", label: "文档" }, { value: "event", label: "日程" }, { value: "meeting", label: "妙记" },
];
export const kindLabel = (k: string) => KINDS.find(o => o.value === k)?.label ?? k;
export const SETTING_KIND: Record<Setting["kind"], string> = { chat: "会话", doc: "文档", wiki: "知识库页面和它下面的", folder: "文件夹", space: "整个知识库" };

/** 一个会话现在这样，是因为什么。主人订阅过的会话也算单独设的，只是要在 设置 → 采集 里取消。 */
export const because = (d: Decided<unknown>, own: boolean) => (d.by === "rule" ? `${d.everyone ? "全局" : ""}规则“${d.name}”` : d.by === "default" ? "按默认" : own ? "单独设的" : "在 设置 → 采集 里订阅了它");
/** 选择框里“不单独设”那一项：没单独设时写着现在是什么，设过的写着能恢复。 */
export const followOption = (d: Decided<Collect | Scope> | null, label: string) =>
  ({ value: "" as const, label: d && d.by !== "setting" ? `${label}（${d.by === "rule" ? "按规则" : "默认"}）` : "按规则和默认", hint: "不单独设，跟着规则和默认走" });

// ------------------------------------------------------------------ 规则的条件

type Input = "kinds" | "targets" | "words" | "flag" | "sentence";
/** `noun`：一句话里怎么叫它；`yes`、`no`：是不是的那几项，一句话里怎么说。 */
export const FIELDS: { value: Field; label: string; input: Input; hint?: string; noun?: string; yes?: string; no?: string }[] = [
  { value: "kind", label: "类型", input: "kinds" },
  { value: "target", label: "具体的会话或文档", input: "targets" },
  { value: "name", label: "名字", input: "words", hint: "群名、文档标题" },
  { value: "peer", label: "和谁的单聊", input: "words", noun: "单聊的对方" },
  { value: "muted", label: "免打扰", input: "flag", yes: "设了免打扰", no: "没设免打扰" },
  { value: "external", label: "外部成员", input: "flag", yes: "有外部成员", no: "没有外部成员" },
  { value: "offHours", label: "发的时间", input: "flag", yes: "工作时间以外", no: "工作时间里" },
  { value: "text", label: "内容里的词", input: "words", noun: "内容", hint: "要读到内容才知道" },
  { value: "sender", label: "谁说的", input: "words", noun: "说话的人", hint: "要读到内容才知道" },
  { value: "about", label: "一句话说明", input: "sentence", hint: "模型看内容判断，比如“聊到招聘和薪资的”" },
];
const fieldOf = (field: Field) => FIELDS.find(f => f.value === field)!;
export const inputOf = (field: Field) => fieldOf(field).input;
/** 怎么比；`!` 开头的是反过来。 */
const HOW = { in: "是", "!in": "不是", contains: "包含", "!contains": "不包含", startsWith: "开头是", "!startsWith": "开头不是", endsWith: "结尾是", "!endsWith": "结尾不是" } as const;
export type How = keyof typeof HOW | "is" | "!is";
export const howLabel = (field: Field, how: How) => (field === "about" ? (how === "in" ? "符合" : "不符合") : how === "is" ? fieldOf(field).yes! : how === "!is" ? fieldOf(field).no! : HOW[how]);
const TEXTS: How[] = ["contains", "!contains", "in", "!in", "startsWith", "!startsWith", "endsWith", "!endsWith"];
export const howsOf = (field: Field): How[] => (inputOf(field) === "words" ? TEXTS : inputOf(field) === "flag" ? ["is", "!is"] : ["in", "!in"]);

/** 编辑里的一行。`text` 是正在打的几个词，用顿号隔开，或那一句话；类型和具体的会话在 `ids`。`hold`：模型判断不了就先不采集。 */
export type Row = { field: Field; how: How; ids: string[]; text: string; hold?: boolean };
export const newRow = (field: Field = "name"): Row => ({ field, how: howsOf(field)[0], ids: [], text: "" });
const SEPARATORS = /[,，、]/;
const words = (text: string) => text.split(SEPARATORS).map(w => w.trim()).filter(Boolean);
const valuesOf = (r: Row) => (inputOf(r.field) === "words" ? words(r.text) : inputOf(r.field) === "sentence" ? [r.text.trim()].filter(Boolean) : r.ids);

function leafRow(c: Condition): Row | null {
  const no = "not" in c, leaf = no ? c.not : c;
  if (!("field" in leaf)) return null;
  if (leaf.op === "is") return { ...newRow(leaf.field), how: (leaf.value === true) !== no ? "is" : "!is" };
  const how = `${no ? "!" : ""}${leaf.op === "equals" ? "in" : leaf.op}` as How, values = [leaf.value].flat().map(String);
  if (!howsOf(leaf.field).includes(how)) return null;
  if (leaf.field === "about") return { field: "about", how, ids: [], text: values[0], hold: leaf.unsure === "hold" };
  if (inputOf(leaf.field) !== "words") return { field: leaf.field, how, ids: values, text: "" };
  return values.some(v => SEPARATORS.test(v)) ? null : { field: leaf.field, how, ids: [], text: values.join("、") };
}
/** 能画成一行一条的条件；嵌套更深的是 null，页面只读着显示，存的时候原样留下。 */
export function conditionRows(c: Condition): { mode: "all" | "any"; rows: Row[] } | null {
  const rows = ("all" in c ? c.all : "any" in c ? c.any : [c]).map(leafRow);
  return rows.every(r => r !== null) ? { mode: "any" in c ? "any" : "all", rows } : null;
}
/** `names`：会话和文档叫什么，跟着条件一起存，以后看规则时不用再查。 */
export function rowsCondition(mode: "all" | "any", rows: Row[], names: Record<string, string>): Condition {
  const list = rows.map((r): Condition => {
    const op = r.how.replace("!", "") as Leaf["op"], values = valuesOf(r);
    if (r.field === "about") {
      const said: Leaf = { field: "about", op: "equals", value: values[0] ?? "", ...(r.hold ? { unsure: "hold" } : {}) };
      return r.how === "!in" ? { not: said } : said;
    }
    const known = r.field === "target" ? Object.fromEntries(values.filter(v => names[v]).map(v => [v, names[v]])) : {};
    const leaf: Leaf = { field: r.field, op, value: op === "is" ? true : values, ...(Object.keys(known).length ? { names: known } : {}) };
    return r.how.startsWith("!") ? { not: leaf } : leaf;
  });
  return list.length === 1 ? list[0] : mode === "all" ? { all: list } : { any: list };
}

/** 一行读出来：名字包含“聚餐”、“面试”。 */
export function rowText(r: Row, names: Record<string, string>): string {
  if (inputOf(r.field) === "flag") return howLabel(r.field, r.how);
  if (r.field === "about") return `${r.how === "!in" ? "不是" : ""}“${r.text.trim()}”`;
  const values = valuesOf(r).map(v => (r.field === "kind" ? kindLabel(v) : r.field === "target" ? names[v] ?? "一个会话或文档" : v));
  const said = values.map(v => `“${v}”`).join("、");
  return r.field === "kind" || r.field === "target" ? `${r.how === "!in" ? "不是" : ""}${values.join("、")}` : `${fieldOf(r.field).noun ?? fieldOf(r.field).label}${howLabel(r.field, r.how)}${said}`;
}
/** 一条规则管什么，一句话；套了几层的用服务端写好的那句。 */
export function conditionText(c: Condition, says: string, names: Record<string, string>): string {
  const drawn = conditionRows(c);
  return drawn ? drawn.rows.map(r => rowText(r, names)).join(drawn.mode === "all" ? "，并且" : "，或者") : says;
}

// ------------------------------------------------------------------ 编辑一条规则

/** 正在写的规则。`rows` 是 null 时条件画不成一行一条，照 `written` 原样存。`everyone`：是全局规则，只定怎么处理；一句话说明只看文档、日程和妙记。 */
export type Draft = { id?: string; everyone?: boolean; name: string; mode: "all" | "any"; rows: Row[] | null; written?: Condition; says?: string; collect: Collect | null; scope: Scope | null };
export const newDraft = (patch: Partial<Draft> = {}): Draft => ({ name: "", mode: "all", rows: [newRow()], collect: null, scope: null, ...patch });
export const draftOf = (r: Rule, everyone = false): Draft => ({ id: r.id, everyone, name: r.name, collect: r.collect, scope: r.scope, written: r.conditions, says: r.says, ...(conditionRows(r.conditions) ?? { mode: "all", rows: null }) });

/** 条件哪里没写完；空的条件会对上所有会话，不能存。空串是没问题。 */
export function conditionProblem(d: Draft): string {
  if (!d.rows) return "";
  if (!d.rows.length) return "至少写一条条件";
  if (d.rows.filter(r => r.field === "about").length > 1) return "一条规则最多写一句话说明：写进同一句里，或者分成两条规则";
  if (d.everyone && d.rows.some(r => r.field === "about") && !onlyFiles(d)) return "全局的一句话说明只看文档、日程和妙记：加一条“类型 是”这几类，并且选“都满足才算”";
  const empty = d.rows.find(r => inputOf(r.field) !== "flag" && !valuesOf(r).length);
  return empty ? `“${fieldOf(empty.field).label}”那一条还没写完` : "";
}
export const draftProblem = (d: Draft) => conditionProblem(d) || (d.collect || d.scope ? "" : d.everyone ? "选一种处理方式，不然这条规则什么也不改" : "“怎么处理”和“谁能看到”至少选一个，不然这条规则什么也不改");
export const draftCondition = (d: Draft, names: Record<string, string>) => (d.rows ? rowsCondition(d.mode, d.rows, names) : d.written!);
/** 没起名字时用条件当名字。 */
export function draftName(d: Draft, names: Record<string, string>): string {
  if (d.name.trim()) return d.name.trim();
  const said = d.rows ? d.rows.map(r => rowText(r, names)).join(d.mode === "all" ? "，" : "，或") : d.says ?? "";
  return said.length > 58 ? `${said.slice(0, 57)}…` : said;
}
const sentences = (c: Condition): Leaf[] => ("all" in c ? c.all.flatMap(sentences) : "any" in c ? c.any.flatMap(sentences) : "not" in c ? sentences(c.not) : c.field === "about" ? [c] : []);
/** 要模型判断的那一句。 */
export const sentenceIn = (c: Condition): string => String(sentences(c)[0]?.value ?? "");
export const draftSentence = (d: Draft) => (d.rows ? d.rows.find(r => r.field === "about")?.text.trim() ?? "" : sentenceIn(d.written!));
/** 这条规则只管文档、日程或妙记：拿最近的会话试不出来。 */
export const FILES: Kind[] = ["doc", "event", "meeting"];
export const onlyFiles = (d: Draft) => (d.mode === "all" || d.rows?.length === 1) && !!d.rows?.some(r => r.field === "kind" && r.how === "in" && r.ids.length > 0 && r.ids.every(k => FILES.includes(k as Kind)));

/** 第 `i` 条换成 `row`。全局的一句话只看文档、日程和妙记：没限定类型的替他补上，要去掉哪类再改。 */
export function lookAt(d: Draft, i: number, row: Row): Draft {
  const next = { ...d, rows: d.rows!.map((r, at) => (at === i ? row : r)) };
  if (row.field !== "about" || !d.everyone || onlyFiles(next)) return next;
  return { ...next, mode: "all", rows: [{ ...newRow("kind"), ids: [...FILES] }, ...next.rows.filter(r => r.field !== "kind")] };
}

/** 第 `from` 条挪到第 `to` 个位置。 */
export function moved<T>(list: T[], from: number, to: number): T[] {
  const out = [...list];
  out.splice(Math.min(Math.max(to, 0), list.length - 1), 0, ...out.splice(from, 1));
  return out;
}

// ------------------------------------------------------------------ 已采集的内容、没采集的

export type Kept = { id: string; kind: "chat" | "doc" | "event" | "meeting"; what: Kind; title: string; updatedAt: string; url?: string; scope: Scope; said: boolean; target?: string; labels?: string[] };
/**
 * 个人空间里的一份现在谁能看。不是仅私下的，飞书里本来就看得到它的同事也查得到（src/kernel/identity/chat-readers.ts）；
 * `owner`：omem 的主人能看这个人的个人空间时，怎么叫他。
 */
export function whoReads(k: Pick<Kept, "what" | "scope">, owner: string | null): string {
  const others = k.scope === "private" ? [] : [k.what === "doc" ? "飞书里有权限的同事" : ["group", "topic", "p2p"].includes(k.what) ? "会话里的同事" : null, owner].filter(x => x !== null);
  return others.length ? `${["你", ...others.slice(0, -1)].join("、")}和${others.at(-1)}能看` : "只有你能看";
}
/** 日程和妙记不参与判断归哪个空间，只在前两档之间换。 */
export const scopesFor = (k: Pick<Kept, "target">) => (k.target ? SCOPE : SCOPE.slice(0, 2));

const DAY = 86400_000;
export const TIMES = [{ value: "", label: "不限时间" }, { value: "7", label: "最近 7 天" }, { value: "30", label: "最近 30 天" }, { value: "90", label: "最近 90 天" }, { value: "-90", label: "90 天以前" }];
export function timeRange(value: string, now = Date.now()): { since?: string; until?: string } {
  const days = Number(value);
  return !days ? {} : { [days > 0 ? "since" : "until"]: new Date(now - Math.abs(days) * DAY).toISOString() };
}

/** `sure`：模型判的，有多大把握；`waits`：还没判过，是模型没响应，还是没把握。 */
export type NotKept = { kind: string; target: string; messageId: string; name: string; by: Origin["by"]; rule: string | null; ruleName: string | null; everyone?: true; at: string; sure?: number; waits?: "model" | "doubt" };
export const percent = (sure: number) => `${Math.round(sure * 100)}%`;
/** 一句话规则怎么没采集的；固定条件定的是空串。 */
export const judgedText = (r: Pick<NotKept, "sure" | "waits">) => (r.waits === "model" ? "模型没有响应，还没判过，先不采集；恢复后自动补上" : r.waits === "doubt" ? `模型没把握（${percent(r.sure ?? 0)}），先没采集` : r.sure === undefined ? "" : `模型判的，把握 ${percent(r.sure)}`);
export const notKeptWhat = (r: NotKept) =>
  r.kind === "chat" ? (r.messageId ? "里面的一条消息" : "整个会话") : r.kind === "event" ? "一个日程" : r.kind === "meeting" ? "一份妙记" : "一篇文档";
/** 能不能单独设成采集：会话和文档可以，日程、妙记只能改规则。 */
export const canKeep = (r: Pick<NotKept, "kind">) => r.kind !== "event" && r.kind !== "meeting";
