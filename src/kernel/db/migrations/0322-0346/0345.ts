/**
 * 每份受 Wiki 管理的口径，正文文件在哪个空间的哪个路径，写下时文件和索引各是哪一版。
 * 原来记在 kv 里，那张表只属于这台设备，空间合并和设备拉取都不带它。
 */
export const v345: readonly string[] = [
  `create table definition_files(
    source_id text primary key references sources(id) on delete cascade,
    space_id text not null,
    uri text not null,
    file_hash text not null,
    index_hash text not null,
    updated_at text not null
  );
  insert into definition_files(source_id,space_id,uri,file_hash,index_hash,updated_at)
    select s.id,json_extract(k.value,'$.space'),json_extract(k.value,'$.uri'),json_extract(k.value,'$.hash'),json_extract(k.value,'$.index'),s.updated_at
    from kv k join sources s on s.id = substr(k.key,17) where k.key like 'wiki-definition/%';
  delete from kv where key like 'wiki-definition/%';`,
];
