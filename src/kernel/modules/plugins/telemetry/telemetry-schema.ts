import { z } from "zod";
import { telemetryDomains, telemetryTypes, type TelemetryType } from "../../../../../packages/plugin-sdk/telemetry.ts";
export const telemetryLevel = z.enum(["metrics", "meta", "content"]);
export const telemetryContent = z.enum(["session", "tool-io", "messages"]);
export const telemetryDeclaration = z.object({
  events: z.array(z.enum(telemetryDomains)).min(1), level: telemetryLevel.default("metrics"),
  content: z.array(telemetryContent).default([]), members: z.boolean().default(false),
  sendsTo: z.array(z.union([z.httpUrl(), z.string().regex(/^setting:[a-zA-Z][a-zA-Z0-9_]{0,39}$/)])).default([]),
}).strict().refine(v => !(v.events.includes("content") || v.level === "content") || (v.level === "content" && v.content.length > 0),
  "content 域要求 level: content，并列出内容类别");
export const telemetryGrant = z.object({
  enabled: z.boolean().default(false), service: z.boolean().default(false), spaces: z.array(z.string()).default([]),
  level: telemetryLevel.default("metrics"), content: z.array(telemetryContent).default([]), members: z.boolean().default(false),
}).strict();
export type TelemetryDeclaration = z.infer<typeof telemetryDeclaration>;
export type TelemetryGrant = z.infer<typeof telemetryGrant>;
export const levels = ["metrics", "meta", "content"] as const;
export const domainOf = (type: TelemetryType) => type.startsWith("ask.") ? "notify" : type.split(".")[0] as typeof telemetryDomains[number];
export const subscriptionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  events: z.array(z.union([z.enum(telemetryTypes), z.enum(telemetryDomains.map(d => `${d}.*` as const))])).min(1),
  batch: z.object({ maxItems: z.number().int().min(1).max(1000).default(200), maxWaitMs: z.number().int().min(500).default(5000) }).default({ maxItems: 200, maxWaitMs: 5000 }),
});
export function effectiveTelemetry(declared: TelemetryDeclaration, grant: TelemetryGrant) {
  const level = levels[Math.min(levels.indexOf(declared.level), levels.indexOf(grant.level))];
  const content = level === "content" ? declared.content.filter(c => grant.content.includes(c)) : [];
  return { level, content, events: grant.enabled ? declared.events.filter(d => d !== "content" || content.length > 0) : [] };
}
export function telemetryWidened(before: TelemetryDeclaration | undefined, after: TelemetryDeclaration | undefined) {
  if (!after) return false;
  return !before || after.events.some(d => !before.events.includes(d)) || levels.indexOf(after.level) > levels.indexOf(before.level)
    || after.content.some(c => !before.content.includes(c)) || (after.members && !before.members)
    || JSON.stringify([...after.sendsTo].sort()) !== JSON.stringify([...before.sendsTo].sort());
}
