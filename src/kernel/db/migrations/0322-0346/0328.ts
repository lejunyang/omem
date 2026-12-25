/**
 * 全局采集规则（docs/v2/context/capture-privacy.md 3.8）：主人写给所有人的那些，和个人规则在同一张表，`everyone` 为 1；
 * `user_id` 是谁写的。原来的都是个人规则。
 */
export const v328: readonly string[] = [
  "alter table capture_rules add column everyone integer not null default 0",
];
