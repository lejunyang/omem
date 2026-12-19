import type { App } from "../../../core/app.ts";
import { iterate, run } from "../../../core/db.ts";
import { zonedParts, zoneMidnight } from "../../../core/util.ts";
import { ingestedTo, type Source } from "../store.ts";
import { fixedReadingTier } from "./attention.ts";
import { chatIdOf } from "./chat-brief.ts";
import { activeReadingPace } from "./reading-pace.ts";
import { automaticReadingTier, participated, readingOverride } from "./reading-tier.ts";

export type ReadingChoice = ReturnType<typeof automaticReadingTier> & {
  mode: "auto" | "fixed" | "demoted" | "temporary" | "condition";
  expiresAt?: string;
  condition?: string;
};

/** 历史参与能让会话进常规档。只有新发言、被 @ 或转到跟档才清掉连续读空次数。 */
function automaticPace(app: App, source: Source, userId: string, from: number, empty: number, previous?: ReadingChoice) {
  const automatic = automaticReadingTier(app, source, userId, from);
  const chat = chatIdOf(source);
  const reset = empty > 0 && (automatic.tier === "follow" || (chat && participated(app, chat, userId, { sourceId: source.id, from })));
  const count = reset ? 0 : empty;
  const threshold = app.config.ingest.tiers.demoteAfterEmpty;
  const temporary = source.kind === "chat" ? activeReadingPace(app, source.id) : null;
  if (temporary) {
    const { tier, reason, condition, expiresAt } = temporary;
    const demoted = { active: false, count };
    if (!condition) return { choice: { mode: "temporary" as const, tier, reason, expiresAt }, demoted, temporary };
    if (previous?.mode === "condition" && previous.expiresAt === expiresAt && previous.condition === condition)
      return { choice: previous, demoted, temporary };
  }
  const active = automatic.tier === "normal" && threshold > 0 && count >= threshold;
  const choice: ReadingChoice = active
    ? { mode: "demoted", tier: "digest", reason: `连续 ${count} 次读完没有要留的` }
    : { ...automatic, mode: "auto" };
  return { choice, demoted: { active, count }, temporary };
}

export function scheduledReading(app: App, source: Source, userId: string, from: number, empty: number, previous?: ReadingChoice) {
  const pace = automaticPace(app, source, userId, from, empty, previous);
  if (empty !== pace.demoted.count) run(app.db, "update sources set reading_empty=0 where id=?", source.id);
  return pace;
}

/** 只在精读成功后记一次。上一轮读完时，下一批新行可能已经在等。 */
export function recordReading(app: App, source: Source, userId: string, from: number, choice: ReadingChoice, kept: boolean) {
  const threshold = app.config.ingest.tiers.demoteAfterEmpty;
  const { empty } = fixedReadingTier(app, source.id);
  if (kept) {
    if (empty) run(app.db, "update sources set reading_empty=0 where id=?", source.id);
    return threshold > 0 && empty >= threshold;
  }
  if (!threshold) return false;
  const normal = choice.expiresAt ? automaticReadingTier(app, source, userId, from).tier === "normal"
    : choice.tier === "normal" || choice.mode === "demoted";
  if (!normal) return false;
  run(app.db, "update sources set reading_empty=reading_empty+1 where id=?", source.id);
  return empty + 1 >= threshold;
}

/** 材料详情和数据页都看此刻的设置，只有排期和实际精读写入次数。 */
export function readingPace(app: App, source: Source, userId: string) {
  const pin = fixedReadingTier(app, source.id);
  const override = readingOverride(app, source, pin);
  if (override) return { ...override, demoted: { active: false, count: pin.empty },
    temporary: source.kind === "chat" ? activeReadingPace(app, source.id) : null };
  const done = ingestedTo(app, source.id);
  const from = done ? done + 1 : Number(source.meta.appendedFrom ?? 1);
  const { choice: { tier, reason }, demoted, temporary } = automaticPace(app, source, userId, from, pin.empty);
  return { tier, reason, fixed: false, demoted, temporary };
}

/** 轻判跳过和排队等模型都没有 prompt。同一批重试只记一次。 */
export function ingestToday(app: App, userId: string) {
  const zone = app.config.timezone;
  const { year, month, day, date } = zonedParts(Date.now(), zone);
  const start = zoneMidnight(date, zone);
  const tomorrow = zoneMidnight(new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10), zone);
  const counts = new Map<string, number>(), conditions = new Map<string, number>();
  for (const row of iterate<{ input: string }>(app.db,
    `select r.input from runs r where r.kind = 'ingest' and r.user_id = ?
       and (r.finished_at >= ? or r.finished_at is null)
       and exists(select 1 from run_events e where e.run_id = r.id and e.type = 'prompt' and e.at >= ? and e.at < ?)`,
    userId, start.toISOString(), start.toISOString(), tomorrow.toISOString())) {
    const { sourceIds, readingTiers } = JSON.parse(row.input);
    for (const id of readingTiers ? Object.keys(readingTiers) : sourceIds) {
      const bucket = readingTiers?.[id]?.mode === "condition" ? conditions : counts;
      bucket.set(id, (bucket.get(id) ?? 0) + 1);
    }
  }
  return { counts, conditions, tomorrow: tomorrow.getTime() };
}

export function readingDetails(app: App, source: Source, userId: string) {
  const { counts, conditions } = ingestToday(app, userId);
  return { ...readingPace(app, source, userId), readsToday: (counts.get(source.id) ?? 0) + (conditions.get(source.id) ?? 0) };
}
