// 共用表的子类端口（docs/v2/restructure/context.md §2.4）。材料里的口径、案例、聊天，页面里的工作近况、人物卡、案例页，
// 事项里的线，都和父种类共用一张表；哪一行属于哪个子类由提供方给一份端口（各自目录里 classes.ts 的 contextClasses，种类声明的 context.ts 只放声明），
// 组装层 src/app/context-list.ts 登记。共用的读写边界（材料、检索、write_file、upsert_item）只问这里：一条记录属于哪些子类、
// 哪些子类关着。端口按全部声明登记，种类关着也认得出已有的记录，不会降级回父种类。只引入类型、内核的种类快照和错误类型。
import type { ContextId } from "./context-types.ts";
import { contextActive, contextState } from "./context-state.ts";
import { contextDeclaration } from "./context-registry.ts";
import { HttpError } from "../../core/util.ts";

/**
 * 一条规则：写了的条件都要满足。一个端口的几条规则满足任一条就算。字段对应父种类的列：
 * 材料 kind / uri，页面 kind / slug，事项 kind。kind 比较时空值算空串。
 */
export type ClassRule = { kind?: string; uriPrefix?: string; slug?: string; slugPrefix?: string };
export type ContextClassPort = { kind: ContextId; parent: ContextId; rules: readonly ClassRule[] };
/** 要分类的一行：只带父种类有的列。 */
export type ClassRecord = { kind?: string | null; uri?: string | null; slug?: string | null };
/** 规则字段在 SQL 里对应的列（带表别名）；规则用到的字段必须给列。 */
export type ClassColumns = { kind?: string; uri?: string; slug?: string };

const ports = new Map<string, { owner: string; port: ContextClassPort }>();
const keyOf = (port: Pick<ContextClassPort, "kind" | "parent">) => `${port.kind}@${port.parent}`;

/** owner 和登记种类时相同。一个子类在同一个父种类下只登记一份端口；规则不能为空，也不能有空规则。 */
export function registerContextClasses(owner: string, list: readonly ContextClassPort[]): void {
  const keys = new Set<string>();
  for (const port of list) {
    const key = keyOf(port);
    if (ports.has(key) || keys.has(key)) throw new Error(`context 子类端口 ${port.kind}（父种类 ${port.parent}）登记了两次（提供方 ${owner}）`);
    if (!port.rules.length || port.rules.some(rule => !Object.values(rule).some(v => v !== undefined))) {
      throw new Error(`context 子类端口 ${port.kind}（父种类 ${port.parent}）没有规则或有空规则（提供方 ${owner}）`);
    }
    keys.add(key);
  }
  for (const port of list) ports.set(keyOf(port), { owner, port });
}

/** 登记了的端口；给了父种类只列它的。 */
export const contextClassPorts = (parent?: ContextId): readonly ContextClassPort[] =>
  [...ports.values()].map(p => p.port).filter(p => parent === undefined || p.parent === parent);

export function matchesClassRule(rule: ClassRule, record: ClassRecord): boolean {
  if (rule.kind !== undefined && (record.kind ?? "") !== rule.kind) return false;
  if (rule.uriPrefix !== undefined && !(record.uri ?? "").startsWith(rule.uriPrefix)) return false;
  if (rule.slug !== undefined && record.slug !== rule.slug) return false;
  if (rule.slugPrefix !== undefined && !(record.slug ?? "").startsWith(rule.slugPrefix)) return false;
  return true;
}

/** 记录属于的子类，开着的关着的都算，按登记顺序。 */
export function classify(parent: ContextId, record: ClassRecord): ContextId[] {
  return contextClassPorts(parent).filter(p => p.rules.some(rule => matchesClassRule(rule, record))).map(p => p.kind);
}

/** 记录属于的第一个关着的子类；都开着时 null。父种类自己开不开不在这里管。 */
export function closedClassOf(parent: ContextId, record: ClassRecord): ContextId | null {
  return classify(parent, record).find(kind => !contextActive(kind)) ?? null;
}

/** 父种类下关着的子类的全部规则，给候选读取用；全开时是空数组。 */
export function closedClassRules(parent: ContextId): readonly ClassRule[] {
  return contextClassPorts(parent).filter(p => !contextActive(p.kind)).flatMap(p => p.rules);
}

/**
 * `not (…)`：把这些规则描述的行排除掉。两种数据库通用：前缀用 substr 比较（不用 LIKE，路径里可能有 `%`、`_`，
 * 大小写也不放宽），空列先 coalesce 成空串，免得 not 碰上空值把普通行也排掉。规则为空时返回 null。
 */
export function classExclusion(rules: readonly ClassRule[], columns: ClassColumns): { sql: string; params: string[] } | null {
  if (!rules.length) return null;
  const params: string[] = [];
  const column = (field: keyof ClassColumns) => {
    const name = columns[field];
    if (!name) throw new Error(`子类规则用到了 ${field}，这张表没有对应的列`);
    return `coalesce(${name}, '')`;
  };
  // 前缀的长度按字符算，两种数据库的 substr 都按字符；长度是算出来的整数，直接写进 SQL。
  const prefix = (field: keyof ClassColumns, value: string) => {
    params.push(value);
    return `substr(${column(field)}, 1, ${[...value].length}) = ?`;
  };
  const exact = (field: keyof ClassColumns, value: string) => {
    params.push(value);
    return `${column(field)} = ?`;
  };
  const parts = rules.map(rule => {
    const conds: string[] = [];
    if (rule.kind !== undefined) conds.push(exact("kind", rule.kind));
    if (rule.uriPrefix !== undefined) conds.push(prefix("uri", rule.uriPrefix));
    if (rule.slug !== undefined) conds.push(exact("slug", rule.slug));
    if (rule.slugPrefix !== undefined) conds.push(prefix("slug", rule.slugPrefix));
    return `(${conds.join(" and ")})`;
  });
  return { sql: `not (${parts.join(" or ")})`, params };
}

const labelOf = (kind: ContextId) => {
  const label = contextDeclaration(kind)?.declaration.label;
  return label ? `${label}（${kind}）` : kind;
};

/** 种类为什么关着，给拒绝的提示：“口径（definitions）已关闭：设置 context.disabled 关掉了”。 */
export function contextOffText(kind: ContextId): string {
  const off = contextState().off.find(o => o.id === kind);
  const why = !off ? "" : off.reason === "module" ? `模块 ${off.owner} 关着`
    : off.reason === "config" ? "设置 context.disabled 关掉了"
    : `它依赖的${labelOf(off.reason.slice("requires ".length))}关着`;
  return `${labelOf(kind)}已关闭${why ? `：${why}` : ""}`;
}

/** 种类关着时拒绝；what 写被拒的是什么（“读材料 src:x”“建工作线”）。和关闭模块的接口一样用 409 说明现状。 */
export function requireContextOpen(kind: ContextId, what: string): void {
  if (!contextActive(kind)) throw new HttpError(409, `${contextOffText(kind)}，不能${what}。重新打开后照常可用，数据都还在`);
}

/** 记录属于关着的子类时拒绝。 */
export function requireOpenClass(parent: ContextId, record: ClassRecord, what: string): void {
  const kind = closedClassOf(parent, record);
  if (kind) requireContextOpen(kind, what);
}
