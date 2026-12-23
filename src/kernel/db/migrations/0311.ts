/**
 * 替人建的单子（docs/v2/loops/team-tracking.md 3.2、5.4，实现在 src/loops/flows/requests/tickets.ts）：一件事项一种单子一行，
 * 既是“谁同意建、字段是什么”，也是建到哪了的台账，所以重试、重启都不会建出两张。
 * `user_id` 是点头的人，用他自己的登录建；`node` 是在哪台设备上同意的，别的设备不建；`object_id` 是建好的对象。
 */
export const v311: readonly string[] = [
  `create table item_tickets (
    item_id text not null references items(id), kind text not null, user_id text not null references users(id), node text not null,
    state text not null check(state in ('agreed','calling','made','asking','declined')),
    fields text not null, run_id text, ask_id text, object_id text, created_at text not null, updated_at text not null,
    primary key(item_id, kind)
  );
  create index item_tickets_object on item_tickets(object_id);`,
];
