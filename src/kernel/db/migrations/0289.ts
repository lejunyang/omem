/** 通道按发送时的登记保存，旧计数保留空通道。 */
export const v289: readonly string[] = [
  `create table model_sends_new (
    day text not null, site text not null, task text not null, lane text not null default '',
    provider text not null, model text not null, outcome text not null,
    sends integer not null, tokens_in integer not null, tokens_out integer not null,
    primary key(day, site, task, lane, provider, model, outcome)
  );
  insert into model_sends_new(day, site, task, provider, model, outcome, sends, tokens_in, tokens_out)
    select day, site, task, provider, model, outcome, sends, tokens_in, tokens_out from model_sends;
  drop table model_sends;
  alter table model_sends_new rename to model_sends;`,
];
