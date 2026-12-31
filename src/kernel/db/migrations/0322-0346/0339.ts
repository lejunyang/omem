/** 业务层级只扩展可读知识的候选范围。仓库归属 parent_id 仍单独决定权限和交办归属。 */
export const v339: readonly string[] = [
  `alter table spaces add column business_parent_id text references spaces(id);
  create index spaces_business_parent on spaces(business_parent_id);`,
];
