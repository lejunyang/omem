import type { App } from "../../../../core/app.ts";
import { accessibleSpaces } from "../../../../core/users.ts";
import { codeRuns, listPlugins } from "../registry.ts";
import { describeTelemetry } from "./telemetry.ts";

/** Account view exposes only the names and data categories this person may send. */
export function memberTelemetry(app: App, userId: string) {
  const spaces = accessibleSpaces(app, userId);
  return listPlugins().flatMap(p => {
    const t = describeTelemetry(app, p.manifest);
    if (!codeRuns(p) || !t?.grant.enabled || !t.grant.members || !t.declared.members ||
      !t.effective.events.length || (!t.grant.service && !t.grant.spaces.some(s => (spaces === null || spaces.includes(s))))) return [];
    return [{ name: p.manifest.name, level: t.effective.level, content: t.effective.content }];
  });
}
