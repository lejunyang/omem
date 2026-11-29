import { isIP } from "node:net";
import { z } from "zod";

const dns = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
export const hostName = z.string().min(1).max(253).refine(host => dns.test(host) ||
  (host.startsWith("[") && host.endsWith("]") && isIP(host.slice(1, -1)) === 6), "请输入主机名");
export const hostPatternSchema = z.string().min(1).max(253).refine(host => host.startsWith("*.")
  ? dns.test(host.slice(2)) && !isIP(host.slice(2)) : hostName.safeParse(host).success, "请输入主机名或 *. 后缀").toLowerCase();

/** An equality lookup for each suffix uses the host index; *.example.test excludes the apex. */
export function hostCandidates(host: string) {
  const exact = hostName.parse(host).toLowerCase();
  if (isIP(exact) || exact.startsWith("[")) return [exact];
  const parts = exact.split(".");
  return [exact, ...parts.slice(1).map((_, i) => "*." + parts.slice(i + 1).join("."))];
}

export const siteQuerySchema = z.object({
  site: hostName.optional(),
  path: z.string().startsWith("/").max(2048).optional(),
  after: z.string().max(80).optional(),
});

export const sitesSchema = z.array(z.strictObject({
  host: hostPatternSchema,
  pathPrefix: z.string().max(2048).regex(/^\/(?!\/)[^?#\\\s]*$/).optional(),
})).max(100).refine(sites => new Set(sites.map(s => s.host + (s.pathPrefix ?? "/"))).size === sites.length, "站点重复");
