// Participation is who started a top-level interaction, not whose account the run bills or serves.
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { localDay } from "./counting.ts";

type Trigger = { direct: number; via: string | null; kind: string; initiator: string | null; at: string };
const manualKinds = new Set(["ask", "guest", "agent", "code"]);
const manualVias = new Set(["chat", "member", "guest"]);
const eligible = (r: Trigger) => Number(r.direct) === 1 && manualKinds.has(r.kind) && (manualVias.has(r.via ?? "") || r.kind === "guest" && !r.via);
const chunks = (ids: string[], n: number) => Array.from({ length: Math.ceil(ids.length / n) }, (_, i) => ids.slice(i*n, (i+1)*n));

export async function summarizeParticipation(app: App, rows: Trigger[]) {
  const direct = rows.filter(eligible);
  const keys = new Set(direct.flatMap(r => r.initiator ? [r.initiator] : []));
  const users = new Set<string>(), linked = new Map<string, string | null>();
  for (const ids of chunks([...keys].filter(k => k.startsWith("user:")).map(k => k.slice(5)), 400)) {
    for (const r of await all<{id:string}>(app.db, `select id from users where kind='person' and id in (${ids.map(() => "?").join(",")})`, ...ids)) users.add(r.id);
  }
  for (const ids of chunks([...keys].filter(k => k.startsWith("lark:")).map(k => k.slice(5)), 400)) {
    for (const r of await all<{external_id:string;user_id:string}>(app.db, `select distinct i.external_id,i.user_id from identities i join users u on u.id=i.user_id and u.kind='person'
      where (i.channel='lark' or i.channel like 'lark:%') and i.verified_at is not null and i.external_id in (${ids.map(() => "?").join(",")})`, ...ids)) {
      linked.set(r.external_id, linked.has(r.external_id) && linked.get(r.external_id) !== r.user_id ? null : r.user_id);
    }
  }
  const people = new Map<string, Set<string>>(), names = new Set<string>();
  let botRuns = 0, unidentifiedRuns = 0, requestRuns = 0, manualTriggerRuns = 0;
  for (const r of direct) {
    const key = r.initiator ?? "";
    if (key.startsWith("bot:")) { botRuns++; continue; }
    manualTriggerRuns++;
    if (r.kind === "ask" || r.kind === "guest") requestRuns++;
    const at = key.indexOf(":");
    const prefix = at > 0 && key.slice(0, at);
    const id = at > 0 && key.slice(at + 1);
    const member = id && (prefix === "user" && users.has(id) ? id : prefix === "lark" ? linked.get(id) : null);
    const actor = member ? "m:" + member : prefix === "lark" && id ? "g:" + id : null;
    if (!actor) { unidentifiedRuns++; if (prefix === "name" && id) names.add(id); continue; }
    if (!people.has(actor)) people.set(actor, new Set());
    people.get(actor)!.add(localDay(r.at, app.config.timezone));
  }
  const members = [...people.keys()].filter(k => k.startsWith("m:")).length;
  return { distinctParticipants: people.size, members, guests: people.size - members, regularActiveIdentities: [...people.values()].filter(ds => ds.size >= 3).length,
    regularMinDays: 3, manualTriggerRuns, requestRuns, unidentifiedRuns, unresolvedNameLabels: names.size, botRuns,
    mentionRuns: rows.filter(r => Number(r.direct) === 1 && r.via === "mention").length };
}
