/**
 * 插件和账号密码的识别处理材料（docs/v2/context/capture-privacy.md 第 5 节）：
 * - `material_decisions.detail`：谁在哪个时机做了什么、几处、原因，不记内容；`result` 是其中最要紧的一项，找还没看过的两种用新的索引；
 * - `lark_message_lines.redactions`：这一份副本里，这条消息和共用的那一行不同的地方。`text` 是它在这里的正文（空着就是正文没动），有值就不带附件；
 * - `source_routes.copy_of`：团队空间里处理过的那份，是从谁的哪一份做出来的。
 */
export const v313: readonly string[] = [
  `alter table material_decisions add column detail text not null default '[]';
  create index material_decisions_waiting on material_decisions(result, at);
  alter table lark_message_lines add column redactions text;
  alter table source_routes add column copy_of text;
  create index source_routes_copy on source_routes(copy_of);`,
];
