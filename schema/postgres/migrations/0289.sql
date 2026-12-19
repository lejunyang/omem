-- PostgreSQL 直接替换主键，旧计数保留空通道。
alter table model_sends
  add column lane text not null default '',
  drop constraint model_sends_pkey,
  add primary key(day, site, task, lane, provider, model, outcome);
