/** 待核实的个人评测线索。每轮至多一条。任务归并与独立建题均由原题库维护。 */
export const v334: readonly string[] = [
  `create table eval_leads (
    id text primary key, user_id text not null, run_id text not null, space_id text not null, conversation_id text not null,
    reason text not null, question text not null, gap text not null, scope_key text not null, task_key text, case_id text,
    state text not null, build_run text, note text not null default '', created_at text not null, updated_at text not null,
    unique(user_id,run_id)
  );
  create index eval_leads_task on eval_leads(user_id,task_key,scope_key);
  create index eval_leads_work on eval_leads(state,updated_at);
  create index eval_leads_cases on eval_leads(case_id);`,
];
