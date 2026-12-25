/**
 * 整理结果带上自己的向量（docs/v2/context/recall.md）：检索按意思找到这句话，再回到它引用的那几行。
 * 只给最近九十天里现在有效的算，后台补上；向量只属于本机，不随拉取走。
 */
export const v328: readonly string[] = [
  `alter table source_findings add column embedding blob;
  create index source_findings_unembedded on source_findings(created_at) where embedding is null and superseded_at is null and retracted = 0;
  create index source_findings_embedded on source_findings(created_at) where embedding is not null and superseded_at is null and retracted = 0;`,
];
