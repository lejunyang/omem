import { larkConfig } from "../module/config.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";

/** Default origin for links generated during knowledge-base capture. */
export async function knowledgeOrigin(app: App) {
  const set = larkConfig(app).knowledge?.origin;
  if (set) return set.replace(/\/+$/, "");
  const row = await one<{ origin: string }>(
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
