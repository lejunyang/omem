/** 本机各注入在每个槽的每日渲染量。 */
export const v288: readonly string[] = [
  `create table injection_renders (
    day text not null, injection text not null, slot text not null,
    blocks integer not null, chars integer not null, items integer not null, blocks_without_items integer not null,
    primary key(day, injection, slot)
  );`,
];
