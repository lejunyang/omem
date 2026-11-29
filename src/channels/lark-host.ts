import type { App } from "../core/app.ts";

const publicSuffixes = ["feishu.cn", "larksuite.com", "larkoffice.com"];
function under(hostname: string, suffix: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === suffix || host.endsWith("." + suffix);
}
export const publicLarkHost = (host: string) => publicSuffixes.some(s => under(host, s));
export function excludedBrowserHosts(app: App) {
  const origin = app.config.lark.knowledge?.origin;
  const tenant = origin && URL.parse(origin)?.hostname.replace(/\.$/, "");
  return tenant && !publicLarkHost(tenant) ? [...publicSuffixes, tenant] : publicSuffixes;
}
export function browserLarkHost(app: App, host: string) {
  return excludedBrowserHosts(app).some(s => under(host, s));
}
export const larkBrowserMessage = "飞书的消息、文档走现有的工具";
