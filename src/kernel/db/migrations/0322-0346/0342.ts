/** 专题上线后没人用过，要做的事以后放进 Wiki 栏目。表、版本记录和定时任务一起去掉。新库没有这几张表。 */
export const v342: readonly string[] = [
  `drop table if exists topic_checks;
  drop table if exists topic_watches;
  drop table if exists topic_facts;
  drop table if exists topic_subjects;
  drop table if exists topic_revisions;
  drop table if exists topic_heads;
  delete from omem_module_versions where module = 'topics';
  delete from schedules where kind = 'topic-checks';`,
];
