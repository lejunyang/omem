/**
 * 检索方式（`/api/search/plan`，src/context/search/plan/）在页面上怎么读、怎么改：这一层写了什么，没写的现在是多少，
 * 改完要交哪几处。一层只记和上一层不同的，所以“没写”和“写了一样的”是两回事。
 */
export type KindPlan = { weight?: number; max?: number; days?: number; halfLife?: number };
export type Field = keyof KindPlan;
export const FIELDS: Field[] = ["weight", "max", "days", "halfLife"];
export type PlanPatch = { routes?: Record<string, number | boolean>; kinds?: Record<string, KindPlan | false>; rerank?: number | false; here?: number };
/** `in`：直接属于哪几类，只属于一类的没写时跟着它。 */
export type PlanKind = { name: string; label: string; in: string[]; usual?: KindPlan };
export type PlanLine = { key: string; label: string; text: string };
export type PlanVersion = {
  id: string; by: "agent" | "user" | "proposal"; by_user: string; reason: string; created_at: string;
  state: "active" | "replaced" | "reverted"; replaced_at?: string | null; reverted_at?: string | null; reverted_by?: string;
  changes: { key: string; label: string; before: string | null; after: string | null }[];
};
export type PlanView = {
  patch: PlanPatch; above: PlanPatch; lines: PlanLine[]; layer: { id: string } | null; history: PlanVersion[]; people: Record<string, string>;
  kinds: PlanKind[]; routes: { name: string; label: string; usual: number }[]; /** 没打开是 null。 */ rerank: number | null;
};

export const BY_LABEL: Record<PlanVersion["by"], string> = { agent: "对话", proposal: "提议", user: "页面" };

export type Move = { question: string | null; kind: string; title: string; before: number | null; after: number | null };
export type Compared = { questions: number; better: number; worse: number; same: number; missing: number; moves: Move[] };
export type Trial = {
  id: string; /** 看的是所有人的问题，还是只有自己的。 */ everyone: boolean; /** 只看前这么多名。 */ depth: number;
  state: "waiting" | "running" | "done" | "failed"; stage: "order" | "rerank"; done: number; total: number; error?: string;
  result?: { questions: number; enough: boolean; order?: Compared; rerank?: Compared; rerankOff?: boolean; late?: boolean };
};

/** 页面上正在改的一份：不查写成 0 份，没写的没有这一项。 */
export type Draft = { kinds: Record<string, KindPlan>; routes: Record<string, number>; rerank?: number; here?: number };
const kindOf = (k: KindPlan | false | undefined): KindPlan => (k === false ? { weight: 0 } : { ...k });
export function draftOf({ patch, routes }: Pick<PlanView, "patch" | "routes">): Draft {
  const usual = new Map(routes.map((r) => [r.name, r.usual]));
  return {
    kinds: Object.fromEntries(Object.entries(patch.kinds ?? {}).map(([name, k]) => [name, kindOf(k)])),
    routes: Object.fromEntries(Object.entries(patch.routes ?? {}).map(([name, w]) => [name, w === true ? usual.get(name) ?? 1 : Number(w)])),
    ...(patch.rerank === undefined ? {} : { rerank: Number(patch.rerank) }), ...(patch.here === undefined ? {} : { here: patch.here }),
  };
}

type Change = { kinds?: Record<string, Partial<Record<Field, number | null>> | false | null>; routes?: Record<string, number | null>; rerank?: number | false | null; here?: number | null };
/** 和存着的比改了哪几处：去掉的写 null，没动的不写。一处都没改是 null。 */
export function changeOf(view: Pick<PlanView, "patch" | "routes">, draft: Draft): Change | null {
  const was = draftOf(view), out: Change = {};
  const names = (a: object, b: object) => [...new Set([...Object.keys(a), ...Object.keys(b)])];
  const kinds = names(was.kinds, draft.kinds).flatMap((name) => {
    const a = was.kinds[name] ?? {}, b = draft.kinds[name] ?? {}, off = b.weight === 0;
    if (off ? a.weight === 0 : FIELDS.every((f) => a[f] === b[f])) return [];
    const set = FIELDS.filter((f) => b[f] !== undefined);
    return [[name, off ? false : set.length ? Object.fromEntries(FIELDS.filter((f) => a[f] !== b[f]).map((f) => [f, b[f] ?? null])) : null] as const];
  });
  if (kinds.length) out.kinds = Object.fromEntries(kinds);
  const routes = names(was.routes, draft.routes).filter((name) => was.routes[name] !== draft.routes[name]);
  if (routes.length) out.routes = Object.fromEntries(routes.map((name) => [name, draft.routes[name] ?? null]));
  if (was.rerank !== draft.rerank) out.rerank = draft.rerank === undefined ? null : draft.rerank || false;
  if (was.here !== draft.here) out.here = draft.here ?? null;
  return Object.keys(out).length ? out : null;
}
export const changedCount = (c: Change | null) => (c ? Object.keys(c.kinds ?? {}).length + Object.keys(c.routes ?? {}).length + Number("rerank" in c) + Number("here" in c) : 0);

/**
 * 这一类的这一项没在这一层写时，现在是多少、从哪来。先看上一层对它说的，再看它本来的默认，再看它所在的大类；
 * “最多几条”各算各的，不跟大类。没有限制是 undefined。
 */
export function inherited(view: Pick<PlanView, "above" | "kinds">, draft: Draft, name: string, field: Field): { value?: number; from: string } {
  const kind = view.kinds.find((k) => k.name === name), above = view.above.kinds?.[name];
  // 上一层说不查、这一层又写了别的，就是重新查，份数不再跟它。
  const up = above === false && Object.keys(draft.kinds[name] ?? {}).some((f) => f !== field) ? undefined : kindOf(above)[field];
  if (up !== undefined) return { value: up, from: "全局" };
  if (kind?.usual?.[field] !== undefined) return { value: kind.usual[field], from: "默认" };
  const parent = kind?.in.length === 1 && field !== "max" ? view.kinds.find((k) => k.name === kind.in[0]) : undefined;
  if (parent) {
    const own = draft.kinds[parent.name]?.[field], rest = own === undefined ? inherited(view, draft, parent.name, field) : { value: own, from: "" };
    return rest.from === "默认" ? rest : { ...rest, from: rest.from || parent.label };
  }
  return { ...(field === "weight" ? { value: 1 } : {}), from: "默认" };
}

const shares = (w: number) => (w ? `${w} 份` : "不查");
const LONG: Record<number, string> = { 180: "半年", 365: "一年" };
const age = (n: number) => LONG[n] ?? `${n} 天`;
/** 没有限制时怎么说，和有上一层限着、又想放开时交什么（大得等于没有）。 */
export const FREE: Record<Exclude<Field, "weight">, { label: string; value: number }> = {
  max: { label: "不限", value: 50 }, days: { label: "不限", value: 3650 }, halfLife: { label: "不管新旧", value: 3650 },
};
const fieldText = (field: Field, n: number | undefined): string =>
  field === "weight" ? shares(n ?? 1) : n === undefined || n >= FREE[field].value ? FREE[field].label : field === "max" ? `${n} 条` : age(n);
/** 实际在用的那一档：这里写的，没写就是跟着别处的。下拉打开时停在它上面。 */
export function inForce(view: Pick<PlanView, "above" | "kinds">, draft: Draft, name: string, field: Field): number {
  const n = draft.kinds[name]?.[field] ?? inherited(view, draft, name, field).value;
  return field === "weight" ? n ?? 1 : Math.min(n ?? FREE[field].value, FREE[field].value);
}

/** 每一路按名次算分，第 1 名和第 30 名只差三分之一，所以份数在 1 附近要细：1.2 份就能挪十来名。 */
const LEVELS: Record<Field, number[]> = { weight: [0, 0.5, 0.8, 0.9, 1, 1.1, 1.2, 1.5, 2, 3], max: [1, 2, 3, 5, 10, 20], days: [7, 14, 30, 90, 180, 365], halfLife: [7, 30, 90, 180, 365] };
const WEIGHT_HINT: Record<number, string> = { 0.5: "基本都在后面", 0.8: "靠后十来名", 0.9: "靠后几名", 1: "照常", 1.1: "靠前几名", 1.2: "靠前十来名", 1.5: "基本都在前面" };
/** 下拉里的各档；现在的值不在档位上（助手设的）也列上。 */
export function levels(field: Field, now?: number) {
  const list = now === undefined || LEVELS[field].includes(now) || (field !== "weight" && now >= FREE[field].value) ? LEVELS[field] : [...LEVELS[field], now].sort((a, b) => a - b);
  const options = list.map((value) => ({ value, label: fieldText(field, value), ...(field === "weight" && WEIGHT_HINT[value] ? { hint: WEIGHT_HINT[value] } : {}) }));
  return field === "weight" ? options : [{ value: FREE[field].value, label: FREE[field].label }, ...options];
}
/** 选了一档：和没写时一样就不写，免得以后上一层改了它不跟着变。 */
export function withField(view: Pick<PlanView, "above" | "kinds">, draft: Draft, name: string, field: Field, value: number): Draft {
  const { [field]: _, ...rest } = draft.kinds[name] ?? {}, { [name]: __, ...others } = draft.kinds;
  const cleared: Draft = { ...draft, kinds: Object.keys(rest).length ? { ...others, [name]: rest } : others };
  const free = field !== "weight" && value >= FREE[field].value, usual = inherited(view, cleared, name, field).value;
  if (free ? usual === undefined : usual === value) return cleared;
  return { ...cleared, kinds: { ...cleared.kinds, [name]: { ...rest, [field]: value } } };
}

/** 各种找法找的是什么。 */
export const ROUTE_HINT: Record<string, string> = {
  fts: "材料里出现了同样字词的段落。", text: "标题、正文里出现了同样字词的页面、记忆、需求点、口径、事项和画像。", vector: "换了说法、意思相近的。要先打开向量检索。",
  asks: "页面、记忆和口径上写着“别人会怎么问”，和它对得上的。", names: "问题里写着表名、指标名、字段名或别名，登记了它的口径。", symbol: "名字对得上的函数、类和变量。", findings: "群聊和文档读过以后，每件事记的那句话对得上的。",
  uses: "以前有人问得相近，那次回答用上的。", plugins: "插件指出来的。装了带召回能力的插件才有。",
};
const withNow = (list: number[], now?: number) => (now === undefined || list.includes(now) ? list : [...list, now].sort((a, b) => a - b));
const routeText = (w: number) => (w ? `${w} 份` : "不用");
export const routeLevels = (now?: number) => withNow([0, 0.25, 0.5, 1, 1.5, 2, 3], now).map((value) => ({ value, label: routeText(value) }));
const rerankText = (n: number) => (n ? `读前 ${n} 条` : "不重排");
export const rerankLevels = (now?: number) => withNow([0, 10, 20, 30, 40, 60, 100], now).map((value) => ({ value, label: rerankText(value) }));
const hereText = (n: number) => (n === 1 ? "照常" : n ? `乘 ${n}` : "不出现");
export const hereLevels = (now?: number) => withNow([0.5, 0.8, 1, 1.1, 1.2, 1.5, 2], now).map((value) => ({ value, label: hereText(value) }));
