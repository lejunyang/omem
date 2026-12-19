/** 精读轻判的全局、会话和成员设置。全局的 scope_id 为空串。 */
export const v295: readonly string[] = [
  `create table decision_plan_layers (
     id text primary key,
     task text not null,
     scope text not null,
     scope_id text not null,
     patch text not null,
     status text not null,
     "by" text not null,
     by_user text not null,
     reason text not null,
     created_at text not null,
     reverted_at text,
     replaces text references decision_plan_layers(id)
   );
   create unique index decision_plan_active on decision_plan_layers(task,scope,scope_id,
     (case when status='active' then 1 end));`,
];
