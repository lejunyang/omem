// 检索在取候选时就避开不要的（docs/v2/restructure/context.md §2.4“检索”一行）：关着的子类（口径、案例、聊天、工作近况、
// 人物卡，src/kernel/modules/context-classes.ts）、这次没要的种类、太旧的。不进候选读取、排序和重排，也不交给插件，所以占不了
// 别的名额。索引照旧留着。
import { type ClassColumns, classExclusion, type ClassRecord, type ClassRule, matchesClassRule } from "../../kernel/modules/context-classes.ts";

/** 不进候选的一条规则：属于它的都不要。`before`：其中早于那时的才不要；`unless`：其中属于这些的照要；`keep`：这几份材料照要。 */
export type SkipRule = ClassRule & { before?: string; unless?: readonly ClassRule[]; keep?: readonly string[] };

/**
 * ` and not (…)` 接在已有条件后面；没有要去掉的时是空串。`at` 是这一行的时间在哪一列，`id` 是材料编号在哪一列。
 * `idSet` 从一个 JSON 数组参数读出编号。接在不经翻译的语句后面时，要给那种数据库自己的写法。
 */
export function andNot(rules: readonly SkipRule[], columns: ClassColumns & { at?: string; id?: string }, idSet = "(select value from json_each(?))"): { sql: string; params: string[] } {
  const plain = (r: SkipRule) => !r.before && !r.unless && !r.keep;
  const closed = classExclusion(rules.filter(plain), columns);
  let sql = closed ? ` and ${closed.sql}` : "";
  const params = [...(closed?.params ?? [])];
  for (const { before, unless, keep, ...rule } of rules.filter(r => !plain(r))) {
    const other = classExclusion([rule], columns)!, kept = unless && classExclusion(unless, columns);
    sql += ` and (${[other.sql, ...(kept ? [`not (${kept.sql})`] : []), ...(before ? [`${columns.at} >= ?`] : []), ...(keep ? [`${columns.id} in ${idSet}`] : [])].join(" or ")})`;
    params.push(...other.params, ...(kept?.params ?? []), ...(before ? [before] : []), ...(keep ? [JSON.stringify(keep)] : []));
  }
  return { sql, params };
}
/** 一条记录该不该去掉，和 `andNot` 说的一样。一次要问几万条，所以先把规则拆开。 */
export function skips(rules: readonly SkipRule[]) {
  const apart = rules.map(({ before, unless, keep, ...rule }) => ({ before, unless, keep, rule }));
  return (r: ClassRecord & { id: string; at: string }) => apart.some(({ before, unless, keep, rule }) =>
    matchesClassRule(rule, r) && !unless?.some(u => matchesClassRule(u, r)) && !keep?.includes(r.id) && (!before || r.at < before));
}

export const sourceColumns = (alias: string) => ({ kind: `${alias}.kind`, uri: `${alias}.uri`, at: `${alias}.updated_at`, id: `${alias}.id` });
/** 片段连着它的材料（chunks c join sources s）时用的列。群聊看那一段里最晚的一条消息：常有人说话的群，自己的更新时间总是今天。 */
export const PASSAGE = { ...sourceColumns("s"), at: "coalesce(c.at, s.updated_at)" };
