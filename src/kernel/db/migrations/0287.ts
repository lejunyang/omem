/** Model sends on this instance, by local calendar day. */
export const v287: readonly string[] = [
  `create table model_sends (
    day text not null, site text not null, task text not null,
    provider text not null, model text not null, outcome text not null,
    sends integer not null, tokens_in integer not null, tokens_out integer not null,
    primary key(day, site, task, provider, model, outcome)
  );`,
];
