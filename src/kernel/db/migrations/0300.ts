export const v300: readonly string[] = [
  `create index sources_doc_lookup on sources(space_id, uri, json_extract(meta,'$.token'), json_extract(meta,'$.documentId'), id)
    where kind='doc' and deleted_at is null;`,
];
