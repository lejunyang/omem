/** 成员原答复与已核实的承诺共用一条事项变化。只有明确的复查时刻才进入到期索引。 */
export const v336: readonly string[] = [
  `alter table item_changes add column commitment text;
  alter table item_changes add column commitment_check text;
  create index item_changes_recheck on item_changes(commitment_check,item_id);`,
];
