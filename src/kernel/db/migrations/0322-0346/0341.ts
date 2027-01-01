/** 会话归属只需要索引里的字段。材料正文可能很大，查删除标记和采集时间时不能沿正文逐页读取。 */
export const v341: readonly string[] = [
  "create index sources_uri_route on sources(uri,deleted_at,captured_at,space_id);",
];
