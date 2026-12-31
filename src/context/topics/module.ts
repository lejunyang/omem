import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { contextDeclarations, tables } from "./context.ts";

const read = { s: "space.read", at: "p.space" } as const;

/** Definitions have no grants. Each consumer reads the original records as the actual audience. */
export const topicsModule: ModuleManifest = {
  id: "topics",
  label: "专题",
  description: "按问题保存字段和筛选条件。使用时重新读原记录，维护和通知分别确认。",
  consumers,
  context: contextDeclarations,
  toolGroups: [
    { id: "topics", label: "专题定义和查询", doc: "topics", capability: "space.read", names: true,
      tools: ["list_topics", "preview_topic", "propose_topic", "read_topic", "preview_topic_record", "propose_topic_record"] },
  ],
  routes: {
    rules: {
      "GET /api/topics/:space": read,
      "POST /api/topics/:space/preview": read,
      "POST /api/topics/:space/propose": read,
      "POST /api/topics/:space/read": read,
      "POST /api/topics/:space/records/preview": read,
      "POST /api/topics/:space/records/propose": read,
    },
    async register(server, app, who) {
      (await import("./http.ts")).register(server, app, who);
    },
  },
  pull: { device: [...tables] },
  migrations: [
    `create table topic_heads(
       id text primary key,
       space_id text not null references spaces(id) on delete cascade,
       personal_by text not null,
       revision text not null,
       meaning text not null,
       enabled integer not null,
       updated_at text not null,
       unique(space_id, personal_by, meaning)
     );
     create table topic_revisions(
       id text primary key,
       topic_id text not null references topic_heads(id) on delete cascade,
       previous_id text,
       definition text not null,
       enabled integer not null,
       stamp text not null,
       proposal_id text not null,
       actor_id text not null,
       recorded_at text not null
     );
     create index topic_revisions_by_topic on topic_revisions(topic_id,recorded_at);`,
    `create table topic_subjects(
       id text primary key,
       space_id text not null references spaces(id) on delete cascade,
       personal_by text not null,
       family text not null,
       identity_hash text not null,
       identity_key text not null,
       revision text not null,
       enabled integer not null,
       created_at text not null,
       updated_at text not null,
       unique(space_id, personal_by, family, identity_hash)
     );
     create table topic_facts(
       id text primary key,
       subject_id text not null references topic_subjects(id) on delete cascade,
       field_id text not null,
       semantic text not null,
       value_type text not null,
       multiple integer not null,
       source_id text references sources(id) on delete set null,
       proof text,
       value_hash text,
       from_at text not null,
       until_at text,
       replaces text not null,
       recorded_at text not null,
       actor_id text not null,
       proposal_id text not null,
       undone_at text,
       undone_by text
     );
     create index topic_facts_subject on topic_facts(subject_id,recorded_at,id);
     create index topic_facts_source on topic_facts(source_id);
     create index topic_facts_proposal on topic_facts(proposal_id);`,
  ],
};
