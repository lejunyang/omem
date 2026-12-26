import { createEmptyCard, fsrs, type Card, type CardInput, type Grade } from "ts-fsrs";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, json, newId, now, zoneMidnight, zonedParts } from "../../core/util.ts";

/**
 * Spaced repetition with FSRS. A card is generated from material (by the tutor
 * role or by hand) and keeps its source references so a review can open the
 * original sentence or explanation.
 */
const scheduler = fsrs({ enable_fuzz: true });

export type StudyCard = {
  id: string;
  spaceId: string;
  front: string;
  back: string;
  sourceRefs: string[];
  dueAt: string;
  createdAt: string;
  suspended: boolean;
  reps: number;
  lapses: number;
  state: number;
  userId: string;
  goalId: string | null;
};
type Row = { id: string; space_id: string; front: string; back: string; source_refs: string; state: string; due_at: string; created_at: string; suspended: number; user_id: string; goal_id: string | null };

const cardOwner = (r: Row) => r.user_id ?? "owner";

const toCard = (r: Row): StudyCard => {
  const s = json<Partial<Card>>(r.state, {});
  return {
    id: r.id,
    spaceId: r.space_id,
    front: r.front,
    back: r.back,
    sourceRefs: json(r.source_refs, []),
    dueAt: r.due_at,
    createdAt: r.created_at,
    suspended: !!r.suspended,
    reps: s.reps ?? 0,
    lapses: s.lapses ?? 0,
    state: (s.state as number) ?? 0,
    userId: cardOwner(r),
    goalId: r.goal_id ?? null,
  };
};

export async function createCard(app: App, input: { spaceId: string; front: string; back: string; sourceRefs?: string[]; userId: string; goalId?: string | null }) {
  const front = input.front.trim();
  if (!front) throw new HttpError(400, "卡片正面不能为空");
  const { userId } = input;
  if (!userId?.trim()) throw new HttpError(400, "创建卡片需要指定用户");
  const dup = await one<{ id: string }>(app.db, "select id from cards where space_id = ? and front = ? and user_id = ?", input.spaceId, front, userId);
  if (dup) return { card: await getCard(app, dup.id), created: false };
  const id = newId("c");
  const card = createEmptyCard(new Date());
  await run(
    app.db,
    "insert into cards(id,space_id,front,back,source_refs,state,due_at,created_at,user_id,goal_id) values(?,?,?,?,?,?,?,?,?,?)",
    id,
    input.spaceId,
    front,
    input.back.trim(),
    JSON.stringify(input.sourceRefs ?? []),
    JSON.stringify(card),
    card.due.toISOString(),
    now(),
    userId,
    input.goalId ?? null,
  );
  await app.emit({ type: "changed", entity: "card", id, spaceId: input.spaceId });
  return { card: await getCard(app, id), created: true };
}

export async function getCard(app: App, id: string) {
  const r = await one<Row>(app.db, "select * from cards where id = ?", id);
  if (!r) throw new HttpError(404, "卡片不存在");
  return toCard(r);
}

export type CardFilter = { spaceId?: string; userId: string; goalId?: string };
function where(f: CardFilter, extra: string[] = []) {
  const w = [...extra];
  const p: string[] = [];
  if (f.spaceId) w.push("c.space_id = ?"), p.push(f.spaceId);
  if (f.goalId) {
    // Moving a goal leaves its old cards in their original space.
    w.push("c.goal_id = ?", "c.space_id = (select space_id from learn_goals where id = ? and user_id = ?)");
    p.push(f.goalId, f.goalId, f.userId);
  }
  w.push("c.user_id = ?"), p.push(f.userId);
  return { sql: `where ${w.join(" and ")}`, params: p };
}

export async function dueCards(app: App, filter: CardFilter, limit = 50) {
  const w = where(filter, ["suspended = 0", "due_at <= ?"]);
  return (await all<Row>(app.db, `select * from cards c ${w.sql} order by due_at limit ?`, now(), ...w.params, limit)).map(toCard);
}

export async function listCards(app: App, filter: CardFilter) {
  const w = where(filter);
  return (await all<Row>(app.db, `select * from cards c ${w.sql} order by created_at desc limit 1000`, ...w.params)).map(toCard);
}

/** rating: 1 again, 2 hard, 3 good, 4 easy */
export async function reviewCard(app: App, id: string, rating: 1 | 2 | 3 | 4, userId: string) {
  const r = await one<Row>(app.db, "select * from cards where id = ?", id);
  if (!r || cardOwner(r) !== userId) throw new HttpError(404, "卡片不存在");
  const stored = json<CardInput>(r.state, createEmptyCard() as unknown as CardInput);
  const at = new Date();
  const next = scheduler.next(stored, at, rating as Grade).card;
  await run(app.db, "update cards set state = ?, due_at = ? where id = ?", JSON.stringify(next), next.due.toISOString(), id);
  await run(app.db, "insert into card_reviews(card_id, at, rating, user_id) values(?,?,?,?)", id, at.toISOString(), rating, userId);
  return getCard(app, id);
}

export async function updateCard(app: App, id: string, patch: { front?: string; back?: string; suspended?: boolean }, userId: string) {
  const c = await getCard(app, id);
  if (c.userId !== userId) throw new HttpError(404, "卡片不存在");
  await run(app.db, "update cards set front=?, back=?, suspended=? where id=?", patch.front ?? c.front, patch.back ?? c.back, (patch.suspended ?? c.suspended) ? 1 : 0, id);
  return getCard(app, id);
}

/** When today began in the owner's time zone. */
function startOfToday(app: App) {
  return zoneMidnight(zonedParts(new Date(), app.config.timezone).date, app.config.timezone).toISOString();
}

export async function studyStats(app: App, f: CardFilter) {
  const filter = where(f);
  const counts = (await one<{ total: number; due: number }>(app.db,
    `select count(*) total, count(case when suspended=0 and due_at <= ? then 1 end) due from cards c ${filter.sql}`, now(), ...filter.params))!;
  const today = (await one<{ n: number }>(app.db, `select count(*) n from card_reviews r join cards c on c.id = r.card_id ${filter.sql} and r.at >= ?`, ...filter.params, startOfToday(app)))?.n ?? 0;
  return { ...counts, reviewedToday: today };
}

/**
 * How learning is going: recall rate (share of reviews rated good/easy), cards
 * that keep being forgotten, consecutive study days.
 */
export async function learningProgress(app: App, filter: CardFilter, days = 30) {
  const f = where(filter);
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const reviews = await all<{ at: string; rating: number }>(app.db, `select r.at, r.rating from card_reviews r join cards c on c.id = r.card_id ${f.sql} and r.at >= ? order by r.at`, ...f.params, since);
  const recall = reviews.length ? reviews.filter((r) => r.rating >= 3).length / reviews.length : null;
  const dayOf = (t: string | number) => zonedParts(t, app.config.timezone).date;
  const dayset = new Set(reviews.map((r) => dayOf(r.at)));
  let streak = 0;
  for (let d = Date.now(); dayset.has(dayOf(d)); d -= 86400_000) streak++;
  const cards = (await all<Row>(app.db, `select * from cards c ${f.sql}`, ...f.params)).map(toCard);
  const weak = cards.filter((c) => c.lapses >= 2).sort((a, b) => b.lapses - a.lapses).slice(0, 15);
  const mature = cards.filter((c) => c.state === 2 && c.reps >= 4).length;
  return { reviews: reviews.length, recall, streak, cards: cards.length, mature, weak: weak.map((c) => ({ id: c.id, front: c.front, lapses: c.lapses })) };
}
