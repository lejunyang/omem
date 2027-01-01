/** 受 Wiki 管理的口径各有一条归属。按材料编号核对，不能因目录改名或关闭收录而丢失。 */
export const publishedDefinition = "exists (select 1 from definition_files where source_id = sources.id)";
