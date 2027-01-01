drop table if exists "topic_checks";

drop table if exists "topic_watches";

drop table if exists "topic_facts";

drop table if exists "topic_subjects";

drop table if exists "topic_revisions";

drop table if exists "topic_heads";

delete from "omem_module_versions" where "module" = 'topics';

delete from "schedules" where "kind" = 'topic-checks';
