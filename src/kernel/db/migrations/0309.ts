/**
 * 需求的提醒（docs/v2/loops/team-tracking.md 2.3，src/context/items/tracking/signals/）：
 * - `flow_objects.signals`：插件对这张单子最近一次给的提醒，和它是凭什么事实给的；
 * - `item_signals`：一件事项上现在有效的全部提醒，各从什么时候起；`judged` 是一句话标准上次的回答；
 * - `signal_feedback`：谁说哪一条不对，当时是什么样。
 */
export const v309: readonly string[] = [
  `alter table flow_objects add column signals text not null default '{}';
  create table item_signals (
    item_id text primary key references items(id) on delete cascade,
    signals text not null default '[]', judged text not null default '{}', updated_at text not null
  );
  create table signal_feedback (
    id text primary key, space_id text not null, item_id text not null references items(id) on delete cascade,
    signal text not null, label text not null, user_id text not null, facts text not null, at text not null
  );
  create index signal_feedback_space on signal_feedback(space_id, signal, at);`,
];
