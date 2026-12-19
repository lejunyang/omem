import type { App } from "../../../core/app.ts";
import { iterate } from "../../../core/db.ts";
import { zonedParts, zoneMidnight } from "../../../core/util.ts";
import { ingestedTo, type Source } from "../store.ts";
import { fixedReadingTier, LEVEL_LABELS } from "./attention.ts";
import { automaticReadingTier } from "./reading-tier.ts";

/** 关注级别决定是否整理。能整理的材料再看本人或成员固定的档位。 */
export function readingOverride(app: App, source: Source) {
  const level = source.level?.level;
  const pin = fixedReadingTier(app, source.id);
  if (level === "reference" || level === "ignore")
    return { tier: "store" as const, reason: `关注级别为${LEVEL_LABELS[level]}`, fixed: !!pin.tier };
  if (pin.tier) return { tier: pin.tier, reason: pin.by === "owner" ? "本人手动固定" : "成员手动固定", fixed: true };
}

/** 轻判跳过和排队等模型都没有 prompt。同一批重试只记一次。 */
export function ingestToday(app: App, userId: string) {
  const zone = app.config.timezone;
  const { year, month, day, date } = zonedParts(Date.now(), zone);
  const start = zoneMidnight(date, zone);
  const tomorrow = zoneMidnight(new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10), zone);
  const counts = new Map<string, number>();
  for (const row of iterate<{ input: string }>(app.db,
    `select r.input from runs r where r.kind = 'ingest' and r.user_id = ?
       and (r.finished_at >= ? or r.finished_at is null)
       and exists(select 1 from run_events e where e.run_id = r.id and e.type = 'prompt' and e.at >= ? and e.at < ?)`,
    userId, start.toISOString(), start.toISOString(), tomorrow.toISOString())) {
    const { sourceIds, readingTiers } = JSON.parse(row.input);
    for (const id of readingTiers ? Object.keys(readingTiers) : sourceIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return { counts, tomorrow: tomorrow.getTime() };
}

export function readingDetails(app: App, source: Source, userId: string) {
  const done = ingestedTo(app, source.id);
  const from = done ? done + 1 : Number(source.meta.appendedFrom ?? 1);
  const choice = readingOverride(app, source) ?? { ...automaticReadingTier(app, source, userId, from), fixed: false };
  return { ...choice, readsToday: ingestToday(app, userId).counts.get(source.id) ?? 0 };
}
