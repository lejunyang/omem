/**
 * 大需求的计划（docs/v2/loops/team-tracking.md 第 4 节，src/context/items/tracking/plan/）：
 * - `item_links`：`item_id` 要等 `waits_for` 做完。`origin` 是人连的、外部单子上带来的、拆分时定的。`due`、`upstream_due` 是这一头
 *   上次排日期时两边各是哪天，上游后来拖晚了，还知道它原来排在上游之后几天。去掉的留着行（`removed_at`），人去掉的（`removed_by`）
 *   外部单子再带来也不接回去；
 * - `item_milestones`：挂在一条线上，`needs` 是对下面事项的要求，`reached_at` 是满足的那一轮。
 */
export const v314: readonly string[] = [
  `create table item_links (
    item_id text not null references items(id) on delete cascade, waits_for text not null references items(id) on delete cascade,
    origin text not null check(origin in ('manual','ticket','breakdown')), added_by text, due text, upstream_due text,
    created_at text not null, removed_at text, removed_by text, updated_at text not null,
    primary key(item_id, waits_for)
  );
  create index item_links_waits on item_links(waits_for);
  create table item_milestones (
    id text primary key, item_id text not null references items(id) on delete cascade, name text not null, due text,
    needs text not null, reached_at text, added_by text not null, created_at text not null, removed_at text, updated_at text not null
  );
  create index item_milestones_item on item_milestones(item_id);`,
];
