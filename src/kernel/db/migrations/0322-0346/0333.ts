/** 本地知识评测。题目另有原答与录像，核实记录只引用可重读的证据。报告只存名次。 */
export const v333: readonly string[] = [
  `create table eval_expectations (
    id text primary key, user_id text not null, case_id text not null, edition integer not null, parent_id text,
    state text not null, run_id text not null, family text not null, body text not null, evidence text not null,
    spaces text not null, note text not null, created_at text not null,
    unique(case_id,edition)
  );
  create index eval_expectations_user on eval_expectations(user_id,case_id,edition);
  create table eval_cohorts (
    id text primary key, user_id text not null, name text not null, edition integer not null, purpose text not null,
    revisions text not null, created_at text not null, unique(user_id,name,edition)
  );
  create table eval_retrieval_reports (
    id text primary key, user_id text not null, cohort_id text, settings text not null, outcomes text not null, created_at text not null
  );
  create index eval_reports_user on eval_retrieval_reports(user_id,cohort_id,created_at);`,
];
