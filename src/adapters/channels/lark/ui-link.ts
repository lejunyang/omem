import type { App } from "../../../core/app.ts";
import { uiLink } from "../../../kernel/asks/asks.ts";
import { channelOf } from "../../../kernel/channels/registry.ts";

export type LarkUiLink = { web: string; target: string };

/** The public link and where the main Feishu bot opens the same ask or view. */
export function larkUiLink(app: App, id: string): LarkUiLink {
  const web = uiLink(app, id);
  const work = /^https?:/.test(web) ? channelOf(app, "lark")?.workLink?.(`#/ui/${encodeURIComponent(id)}`) : null;
  return { web, target: work ?? web };
}
