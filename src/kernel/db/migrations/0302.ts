/**
 * “仅私下” (src/kernel/identity/visibility/private.ts): memories, pages and items get the sources' `visibility`
 * ('space' or 'private'). `visibility_by`: who set it by hand, null while it follows what the row was written from.
 * `visibility_at`: when it last changed, so that a device pull carries it on its own (kernel/peers/pull.ts); a page's
 * travels in its file.
 */
export const v302: readonly string[] = [
  "alter table sources add column visibility_by text;",
  "alter table sources add column visibility_at text;",
  "alter table memories add column visibility text not null default 'space';",
  "alter table memories add column visibility_by text;",
  "alter table memories add column visibility_at text;",
  "alter table items add column visibility text not null default 'space';",
  "alter table items add column visibility_by text;",
  "alter table items add column visibility_at text;",
  "alter table pages add column visibility text not null default 'space';",
  "alter table pages add column visibility_by text;",
  "create index sources_visibility on sources(visibility, space_id);",
  "create index memories_visibility on memories(visibility, space_id);",
  "create index items_visibility on items(visibility, space_id);",
  "create index pages_visibility on pages(visibility, space_id);",
];
