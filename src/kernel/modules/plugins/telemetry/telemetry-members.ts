import { seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { accessibleSpaces } from "../../../../core/users.ts";
import { codeRuns, listPlugins } from "../registry.ts";
import { describeTelemetry } from "./telemetry.ts";

/** Account view exposes only the names and data categories this person may send. */
export async function memberTelemetry(app: App, userId: string) {
  const spaces = await accessibleSpaces(app, userId);
  return seqFlatMap(listPlugins(), async p => {
    const t = await describeTelemetry(app, p.manifest);
    if (!codeRuns(p) || !t?.grant.enabled || !t.grant.members || !t.declared.members ||
      !t.effective.events.length || (!t.grant.service && !t.grant.spaces.some(s => (spaces === null || spaces.includes(s))))) return [];
    return [{ name: p.manifest.name, level: t.effective.level, content: t.effective.content }];
  });
}
