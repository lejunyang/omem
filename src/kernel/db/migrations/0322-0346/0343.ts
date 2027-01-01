/**
 * 群聊的段是按哪一版切法切的（context/sources/chunk.ts 的 CHAT_CUT）。0 是早先的切法，由后台重切。查的字段都在索引里：它们排在正文后面，读行要先读完正文。
 * 群聊每段另记里面最晚一条消息的时间：活跃的群，材料的更新时间总是今天，要分新旧只能看段的。
 */
export const v343: readonly string[] = [
  `alter table sources add column chat_cut integer not null default 0;
  create index sources_chat_cut on sources(chat_cut, kind, deleted_at, updated_at, id) where kind = 'chat';
  alter table chunks add column at text;`,
];
