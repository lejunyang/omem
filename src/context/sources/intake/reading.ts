import type { App } from "../../../core/app.ts";
import { iterate, run } from "../../../core/db.ts";
import { zonedParts, zoneMidnight } from "../../../core/util.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { ingestedTo, markIngestedTo, sourceLineCount, type Source } from "../store.ts";
import { fixedReadingTier } from "./attention.ts";
import { chatIdOf } from "./chat-brief.ts";
import { activeReadingPace } from "./reading-pace.ts";
import { automaticReadingTier, linkedItemReason, participated, readingOverride, supportsReadingTier } from "./reading-tier.ts";

type Pin = Awaited<ReturnType<typeof fixedReadingTier>>;

export type ReadingChoice = Awaited<ReturnType<typeof automaticReadingTier>> & {
  mode: "auto" | "fixed" | "demoted" | "temporary" | "condition";
  expiresAt?: string;
  condition?: string;
};

/** 历史参与能让会话进常规档。只有新发言、被 @ 或转到跟档才清掉连续读空次数。 */
async function automaticPace(app: App, source: Source, userId: string, from: number, { empty, digestEmpty }: Pin, previous?: ReadingChoice) {
  const automatic = await automaticReadingTier(app, source, userId, from);
  const chat = chatIdOf(source);
  const reset = empty > 0 && (automatic.tier === "follow" || (chat && await participated(app, chat, userId, { sourceId: source.id, from })));
  const count = reset ? 0 : empty;
  const threshold = app.config.ingest.tiers.demoteAfterEmpty;
  const temporary = source.kind === "chat" ? await activeReadingPace(app, source.id) : null;
  if (temporary) {
    const { tier, reason, condition, expiresAt } = temporary;
    const demoted = { active: false, count };
    if (!condition) return { choice: { mode: "temporary" as const, tier, reason, expiresAt }, demoted, temporary };
    if (previous?.mode === "condition" && previous.expiresAt === expiresAt && previous.condition === condition)
      return { choice: previous, demoted, temporary };
  }
  const normalEmpty = reset ? 0 : empty - digestEmpty;
  const active = automatic.tier === "normal" && threshold > 0 && normalEmpty >= threshold;
  const choice: ReadingChoice = active
    ? { mode: "demoted", tier: "digest", reason: `连续 ${normalEmpty} 次读完没有要留的` }
    : { ...automatic, mode: "auto" };
  return { choice, demoted: { active, count }, temporary };
}

export async function clearReadingEmpty(app: App, id: string) {
  await run(app.db, "update sources set reading_empty=0, reading_digest_empty=0 where id=?", id);
}

export async function scheduledReading(app: App, source: Source, userId: string, from: number, pin: Pin, previous?: ReadingChoice) {
  const pace = await automaticPace(app, source, userId, from, pin, previous);
  if (pin.empty !== pace.demoted.count) await clearReadingEmpty(app, source.id);
  return pace;
}

/** 只在精读成功后记一次。上一轮读完时，下一批新行可能已经在等。 */
export async function recordReading(app: App, source: Source, userId: string, from: number, choice: ReadingChoice, kept: boolean) {
  const { demoteAfterEmpty: threshold, storeAfterEmpty } = app.config.ingest.tiers;
  const { empty, digestEmpty } = await fixedReadingTier(app, source.id);
  if (kept) {
    if (empty) await clearReadingEmpty(app, source.id);
    return threshold > 0 && empty - digestEmpty >= threshold;
  }
  const base = choice.expiresAt ? (await automaticReadingTier(app, source, userId, from)).tier
    : choice.mode === "demoted" ? "normal" : choice.tier;
  // 原本就在汇总档的读空只计入提议，日后换成工作群时仍按常规档原来的次数升降。
  if (base === "digest" && storeAfterEmpty)
    await run(app.db, "update sources set reading_empty=reading_empty+1, reading_digest_empty=reading_digest_empty+1 where id=?", source.id);
  if (base !== "normal" || !threshold) return false;
  await run(app.db, "update sources set reading_empty=reading_empty+1 where id=?", source.id);
  return empty - digestEmpty + 1 >= threshold;
}

/** 只入库也会推进游标。推进前只看这次追加的行，提示只给这份材料的精读用户。 */
export async function storeAppend(app: App, source: Source, pin: Pin) {
  const end = await sourceLineCount(app, source.id);
  if (pin.tier === "store" && source.kind === "chat" && supportsReadingTier(source)) {
    const from = await ingestedTo(app, source.id) + 1;
    if (from <= end) {
      const userId = (await spaceJobUser(app, source.spaceId))!;
      const chat = chatIdOf(source);
      const signal = chat && await participated(app, chat, userId, { sourceId: source.id, from });
      const reason = signal === "mentioned" ? "最近有人 @ 你" : signal === "spoke" ? "你最近发过言" : await linkedItemReason(app, source, userId);
      if (reason) await run(app.db, "update sources set reading_store_hint=? where id=?", JSON.stringify({ userId, reason }), source.id);
    }
  }
  await markIngestedTo(app, source.id, end);
}

/** 材料详情和数据页都看此刻的设置，只有排期和实际精读写入次数。 */
export async function readingPace(app: App, source: Source, userId: string) {
  const pin = await fixedReadingTier(app, source.id);
  const override = await readingOverride(app, source, pin);
  if (override) {
    const hint = pin.hint && JSON.parse(pin.hint);
    const reason = hint?.userId === userId ? `这个会话已改为只入库，${hint.reason}` : override.reason;
    return { ...override, reason, ...(pin.by === "proposal" && { by: pin.by }), demoted: { active: false, count: pin.empty },
      temporary: source.kind === "chat" ? await activeReadingPace(app, source.id) : null };
  }
  const done = await ingestedTo(app, source.id);
  const from = done ? done + 1 : Number(source.meta.appendedFrom ?? 1);
  const { choice: { tier, reason }, demoted, temporary } = await automaticPace(app, source, userId, from, pin);
  return { tier, reason, fixed: false, demoted, temporary };
}

/** 轻判跳过和排队等模型都没有 prompt。同一批重试只记一次。 */
export async function ingestToday(app: App, userId: string) {
  const zone = app.config.timezone;
  const { year, month, day, date } = zonedParts(Date.now(), zone);
  const start = zoneMidnight(date, zone);
  const tomorrow = zoneMidnight(new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10), zone);
  const counts = new Map<string, number>(), conditions = new Map<string, number>();
  for await (const row of iterate<{ input: string }>(app.db,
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

export async function readingDetails(app: App, source: Source, userId: string) {
  const { counts, conditions } = await ingestToday(app, userId);
  return { ...await readingPace(app, source, userId), readsToday: (counts.get(source.id) ?? 0) + (conditions.get(source.id) ?? 0) };
}
