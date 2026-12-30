/** 正式截止的最近一次改动和提取时的证据版本。旧记录保留原有值。 */
export const v335: readonly string[] = [
  `alter table items add column due_revision text;
  alter table item_changes add column due_guard text;`,
];
