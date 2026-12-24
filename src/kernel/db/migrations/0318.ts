/**
 * 材料被改之前的文字（docs/v2/loops/worlds.md 第 2 节，src/context/sources/versions.ts）：`hash` 是正文在 `<数据目录>/source-versions` 里的文件，
 * 从 `valid_from` 起是这样，`valid_to` 那一刻换成了下一版。只在本机，不随拉取走。
 */
export const v318: readonly string[] = [
  `create table source_versions (
    id text primary key, source_id text not null, space_id text not null, kind text not null, uri text not null, title text not null, meta text not null,
    hash text not null, chars integer not null, stored integer not null, valid_from text not null, valid_to text not null
  );
  create index source_versions_source on source_versions(source_id, valid_to);
  create index source_versions_hash on source_versions(hash);
  create index source_versions_to on source_versions(valid_to, stored);`,
];
