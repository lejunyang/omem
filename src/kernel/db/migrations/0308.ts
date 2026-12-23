/**
 * 一件事的流程和模板不同的地方（docs/v2/loops/flows.md 3.3）：`{ stages, edits }`，整份步骤（含这一级没有的）和逐条改动。
 * 空着就是没改过，也没有按级别增减。
 */
export const v308: readonly string[] = [
  `alter table item_flows add column changes text;`,
];
