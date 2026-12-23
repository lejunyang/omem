/**
 * 团队跟踪往群里发的每一条（docs/v2/loops/team-tracking.md 第 5 节，src/context/items/tracking/push/）：
 * - `kind`：整体状态 / 重要变化 / 推进 / 进群后那句话；`day`：算在哪一天的条数里；`items`：说的是哪几件、找谁；
 * - `text`：要发的原文，改过字的是改过的；`snapshot`：整体状态当时每件在哪几列，下次比、当天更新都看它；
 * - `state`：`gathering` 攒着、`held` 等着给人看、`waiting` 在等人确认、`sending`、`sent`、`dropped` 说了不发、
 *   `lapsed` 当天没处理、`failed` 没发成，后几种的原因在 `reason`；
 * - `node`：哪台设备提的，只有它能接着发；`outcome`：发出去以后有没有人回应、不满意、撤回。
 */
export const v311: readonly string[] = [
  `create table team_posts (
    id text primary key, space_id text not null, kind text not null, chat_id text not null, chat_name text, day text not null,
    items text not null default '[]', why text not null default '', text text not null default '', snapshot text not null default '{}',
    state text not null, reason text, node text not null, ask_id text, message_id text,
    decided_by text, edited integer not null default 0, outcome text not null default '{}',
    created_at text not null, decided_at text, sent_at text, updated_at text not null
  );
  create index team_posts_space on team_posts(space_id, created_at);
  create index team_posts_day on team_posts(chat_id, day);
  create index team_posts_state on team_posts(state, created_at);
  create index team_posts_message on team_posts(message_id);`,
];
