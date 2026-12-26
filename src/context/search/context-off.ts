// 检索在候选阶段避开关着的种类（docs/v2/restructure/context.md §2.4“检索”一行）：关着的页面、记忆、需求整类不查；
// 材料和页面里关着的子类（口径、案例、聊天、工作近况、人物卡）按提供方的端口（src/kernel/modules/context-classes.ts）
// 在各路查询里排掉，不进候选读取、排序和重排，也不交给插件。索引照旧留着。全开时这里什么都不加，查询和结果都和原来一样。
import { dbBackend, one as asyncOne, type Db } from "../../core/db.ts";
import { one as syncOne } from "../../kernel/db/sync.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { closedClassRules, classExclusion, matchesClassRule, type ClassRule } from "../../kernel/modules/context-classes.ts";
import type { HitType } from "./search.ts";

/** 命中类型由哪个种类提供；片段和符号是材料（不可关），按子类排。 */
const KIND_OF: Partial<Record<HitType, string>> = { page: "pages", memory: "memory", requirement: "requirements" };

export type SearchOff = {
  /** 整类关着、这次不查的命中类型。 */
  types: HitType[];
  /** 材料里关着的子类，按 s.kind / s.uri。 */
  sources: readonly ClassRule[];
  /** 页面里关着的子类，按 p.kind / p.slug。 */
  pages: readonly ClassRule[];
};

export function searchOff(): SearchOff {
  return {
    types: (Object.keys(KIND_OF) as HitType[]).filter(t => !contextActive(KIND_OF[t]!)),
    sources: closedClassRules("sources"),
    pages: closedClassRules("pages"),
  };
}

/** ` and not (…)` 接在已有条件后面；没有关着的子类时是空串。 */
export function andNot(rules: readonly ClassRule[], columns: { kind?: string; uri?: string; slug?: string }): { sql: string; params: string[] } {
  const r = classExclusion(rules, columns);
  return r ? { sql: ` and ${r.sql}`, params: r.params } : { sql: "", params: [] };
}

export const sourceColumns = (alias: string) => ({ kind: `${alias}.kind`, uri: `${alias}.uri` });

/**
 * 向量扫描里跳过属于关着子类的片段：只在一行的分数够进前 K 时才问它属于哪份材料（主键查一次，记下），
 * 所以关着的片段占不了前 K 的位置，查询次数也只和进过前 K 的行数有关。没有关着的子类时返回 undefined。
 * SQLite 读进程直接查本地文件，PostgreSQL 等查询返回后再决定是否入选。
 */
export type ChunkSkip = (chunkId: number) => boolean | Promise<boolean>;
export function chunkSkip(db: Db, rules: readonly ClassRule[] | undefined): ChunkSkip | undefined {
  if (!rules?.length) return undefined;
  const seen = new Map<number, boolean>();
  const one = dbBackend(db) === "sqlite" ? syncOne : asyncOne;
  type Source = { kind: string; uri: string };
  return (chunkId) => {
    const cached = seen.get(chunkId);
    if (cached !== undefined) return cached;
    const remember = (r?: Source) => {
      const skip = !!r && rules.some(rule => matchesClassRule(rule, r));
      seen.set(chunkId, skip);
      return skip;
    };
    const row = one<Source>(db, "select s.kind, s.uri from chunks c join sources s on s.id = c.source_id where c.id = ?", chunkId);
    return row instanceof Promise ? row.then(remember) : remember(row);
  };
}
