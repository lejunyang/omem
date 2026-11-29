import { z } from "zod";
import { sitesSchema } from "./hosts.ts";

export const browserSiteSchema = sitesSchema.element.extend({
  environment: z.enum(["dev", "staging", "prod"]).optional(),
  repo: z.string().trim().min(1).max(100).optional(),
});
export type BrowserSite = z.infer<typeof browserSiteSchema>;
export const siteKey = (s: BrowserSite) => s.host + (s.pathPrefix ?? "/").replace(/\/+$/, "");
export const browserSitesSchema = z.array(browserSiteSchema).max(100).refine(
  sites => new Set(sites.map(siteKey)).size === sites.length, "同一空间不能重复登记同一主机和路径",
);
