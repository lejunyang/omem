// 单独一个文件：检索子进程只要这一句 SQL，不用加载关注程度的整套代码。
/** SQL for the effective level of `sources <alias>` (null = normal), the same rule as `effectiveLevel` (attention.ts). */
export const levelSql = (a = "s") =>
  `(case when ${a}.node_level is not null and ((${a}.attention is null and ${a}.attention_by is null) or instr('rule,agent,member,owner', coalesce(${a}.node_level_by, 'agent')) > instr('rule,agent,member,owner', coalesce(${a}.attention_by, 'agent'))) then nullif(${a}.node_level, 'normal') else ${a}.attention end)`;
