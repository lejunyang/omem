import type { App } from "../core/app.ts";

export const publicLarkHost = (host: string) => /(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/i.test(host.replace(/\.$/, ""));

export function browserLarkHost(app: App, hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const origin = app.config.lark.knowledge.origin;
  const tenant = origin && URL.parse(origin)?.hostname.replace(/\.$/, "");
  return publicLarkHost(host) || !!(tenant && (host === tenant || host.endsWith("." + tenant)));
}
export const larkBrowserMessage = "飞书的消息、文档走现有的工具";
