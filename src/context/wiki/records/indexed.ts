/** 每份受 Wiki 管理的口径沿用原材料编号。按主键核对，不能因目录改名或关闭收录而丢失。 */
const prefix = "wiki-definition/";
export const bindingKey = (id: string) => prefix + id;
export const publishedDefinition = `exists (select 1 from kv where key = concat('${prefix}', sources.id))`;
