/**
 * 单子关联的单子自动挂到同一件事项上（docs/v2/loops/team-tracking.md 2.7，src/context/items/tracking/linked.ts）：
 * - `item_materials.via`：这张是跟着哪张单子（`flow_objects` 的编号）自动挂上的；有人挂的、订阅带来的、替人建的为空；
 * - `item_object_skips`：有人从事项上摘掉过的单子，再关联上也不自动挂回来。
 */
export const v316: readonly string[] = [
  `alter table item_materials add column via text;
  create table item_object_skips (
    item_id text not null references items(id) on delete cascade, object_id text not null, at text not null,
    primary key(item_id, object_id)
  );`,
];
