/** 已用于证据的逻辑地址保留原件或分享入口的身份。路径只存摘要，正文、版本和行段沿用原记录。 */
export const v340: readonly string[] = [
  `create table source_addresses(
    address_key text primary key,
    space_id text not null references spaces(id) on delete cascade,
    source_ref text not null
  );
  create index source_addresses_by_space on source_addresses(space_id,source_ref);
  create index sources_address_title on sources(space_id,kind,title);`,
];
