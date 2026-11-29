import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";

/** Origin shared by knowledge-base links and the browser's fixed Feishu exclusions. */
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
function tenantHost(app: App) {
  return URL.parse(knowledgeOrigin(app))?.hostname.replace(/\.$/, "");
}
export function excludedBrowserHosts(app: App) {
  const tenant = tenantHost(app);
  return tenant && !publicLarkHost(tenant) ? [...publicSuffixes, tenant] : publicSuffixes;
}
export function browserLarkHost(app: App, host: string) {
  if (publicLarkHost(host)) return true;
  const tenant = tenantHost(app);
  return !!tenant && under(host, tenant);
}
export const larkBrowserMessage = "飞书的消息、文档走现有的工具";
