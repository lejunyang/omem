-- PostgreSQL 的表达式索引随翻译规则变化。已有库即使没有待执行的结构版本，也要换掉旧定义。
do $$
begin
  if not exists (
    select 1 from pg_depend
    where classid = 'pg_class'::regclass and objid = 'rules_full_access'::regclass
      and refclassid = 'pg_proc'::regclass and refobjid = 'omem_compat.json(jsonb)'::regprocedure
  ) then
    drop index rules_full_access;
    create index rules_full_access on rules(id,name)
      where omem_compat.instr(omem_compat.json(actions), '"fullAccess":true') > 0;
  end if;

  if exists (
    select 1 from pg_attribute
    where attrelid = 'flow_runner_deadlines'::regclass and attnum = 1 and atttypid = 'text'::regtype
  ) then
    drop index flow_runner_deadlines;
    create index flow_runner_deadlines on item_stages(omem_compat.json_numeric(control,'$.runnerDeadline'))
      where state='doing' and omem_compat.json_numeric(control,'$.reported') is distinct from 1;
  end if;
end $$;
