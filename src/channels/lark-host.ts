import type { App } from "../core/app.ts";
import { all, one } from "../core/db.ts";

/** Default origin for links generated during knowledge-base capture. */
export function knowledgeOrigin(app: App) {
  const set = app.config.lark.knowledge?.origin;
  if (set) return set.replace(/\/+$/, "");
  const row = one<{ origin: string }>(
    app.db,
    `select substr(uri, 1, instr(substr(uri, 9), '/') + 7) origin, count(*) n
     from (select uri from sources where kind = 'doc' and deleted_at is null
           and (uri like 'https://%/wiki/%' or uri like 'https://%/docx/%')
           order by updated_at desc limit 500)
     group by 1 order by n desc limit 1`,
  );
  return row?.origin || "https://www.feishu.cn";
}

const publicSuffixes = ["feishu.cn", "larksuite.com", "larkoffice.com"];
function under(hostname: string, suffix: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === suffix || host.endsWith("." + suffix);
}
export const publicLarkHost = (host: string) => publicSuffixes.some(s => under(host, s));
export function excludedBrowserHosts(app: App) {
  const configured = app.config.lark.knowledge?.origin;
  // Seek to the next origin in sources_lark_doc_origin, regardless of how many pages each contains.
  const origins = configured ? [{ origin: configured }] : all<{ origin: string }>(app.db, `
    with recursive docs(origin) as not materialized (
      select substr(uri, 1, instr(substr(uri, 9), '/') + 7) from sources indexed by sources_lark_doc_origin
      where kind='doc' and deleted_at is null and json_extract(meta,'$.via')='lark-cli'
      and (uri glob 'https://*/*' or uri glob 'http://*/*')
    ), origins(origin) as (
      values ('') union all
      select (select min(origin) from docs where origin > o.origin) from origins o where o.origin is not null
    ) select origin from origins where origin > ''`);
  const custom = new Set<string>();
  for (const { origin } of origins) {
    const host = URL.parse(origin)?.hostname.replace(/\.$/, "");
    if (host && !publicLarkHost(host)) custom.add(host);
  }
  return [...publicSuffixes, ...[...custom].sort()];
}
export function browserLarkHost(excluded: string[], host: string) {
  return excluded.some(suffix => under(host, suffix));
}
export const larkBrowserMessage = "飞书的消息、文档走现有的工具";
