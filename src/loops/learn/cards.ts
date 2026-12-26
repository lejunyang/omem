import { createEmptyCard, fsrs, type Card, type CardInput, type Grade } from "ts-fsrs";
import type { App } from "../../core/app.ts";
import { all, iterate, one, run, withinTx } from "../../core/db.ts";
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

type NewCard = { spaceId: string; front: string; back: string; sourceRefs?: string[]; userId: string; goalId?: string | null };

export async function createCard(app: App, input: NewCard) {
  const front = input.front.trim();
  if (!front) throw new HttpError(400, "卡片正面不能为空");
  const { userId } = input;
  if (!userId?.trim()) throw new HttpError(400, "创建卡片需要指定用户");
  const dup = await one<{ id: string }>(app.db, "select id from cards where space_id = ? and front = ? and user_id = ?", input.spaceId, front, userId);
  if (dup) return { card: await getCard(app, dup.id), created: false };
  const id = await insertCard(app, { ...input, front });
  await app.emit({ type: "changed", entity: "card", id, spaceId: input.spaceId });
  return { card: await getCard(app, id), created: true };
}

async function insertCard(app: App, input: NewCard) {
  const id = newId("c");
  const card = createEmptyCard(new Date());
  await run(
    app.db,
    "insert into cards(id,space_id,front,back,source_refs,state,due_at,created_at,user_id,goal_id) values(?,?,?,?,?,?,?,?,?,?)",
    id,
    input.spaceId,
    input.front,
    input.back.trim(),
    JSON.stringify(input.sourceRefs ?? []),
    JSON.stringify(card),
    card.due.toISOString(),
    now(),
    input.userId,
    input.goalId ?? null,
  );
  return id;
}

/** One pass over existing fronts, preserving the first answer to each new prompt in the file. */
export async function importCards(app: App, userId: string, spaceId: string, text: string) {
  if (!userId?.trim()) throw new HttpError(400, "创建卡片需要指定用户");
  const sep = text.includes("\t") ? "\t" : ";";
  const html = /^#html:true\s*$/im.test(text);
  const pending = new Map<string, string>();
  let count = 0;
  for (const [i, line] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [front, ...rest] = line.replace(/<br\s*\/?>/gi, "\n").split(sep);
    const key = (html ? front.replace(/^&#35;/, "#").replace(/^&amp;/, "&") : front).trim();
    if (!key) throw new HttpError(400, `第 ${i + 1} 行的卡片正面不能为空`);
    if (!pending.has(key)) pending.set(key, rest.join(sep));
    count++;
  }
  if (!count) return { created: 0, skipped: 0 };
  const ids = await withinTx(app.db, async () => {
    for await (const row of iterate<{ front: string }>(app.db, "select front from cards where user_id = ? and space_id = ?", userId, spaceId)) {
      pending.delete(row.front);
      if (!pending.size) break;
    }
    const ids: string[] = [];
    for (const [front, back] of pending) ids.push(await insertCard(app, { userId, spaceId, front, back }));
    return ids;
  });
  for (const id of ids) await app.emit({ type: "changed", entity: "card", id, spaceId });
  return { created: ids.length, skipped: count - ids.length };
}

/** Export only the text fields, with no limit from the paged web list. */
export async function* exportCards(app: App, userId: string, spaceId = "") {
  const clean = (s: string) => s.replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
  // Anki treats a leading # as a comment. Protect a literal entity prefix as well.
  const prompt = (s: string) => clean(s).replace(/^&/, "&amp;").replace(/^#/, "&#35;");
  yield "#separator:tab\n#html:true\n";
  for await (const c of iterate<{ front: string; back: string }>(app.db,
    "select front, back from cards where user_id = ? and (? = '' or space_id = ?) order by created_at desc, id desc", userId, spaceId, spaceId))
    yield `${prompt(c.front)}\t${clean(c.back)}\n`;
}

export async function getCard(app: App, id: string) {
  const r = await one<Row>(app.db, "select * from cards where id = ?", id);
  if (!r) throw new HttpError(404, "卡片不存在");
  return toCard(r);
}

export type CardFilter = { spaceId?: string; userId: string; goalId?: string; createdThrough?: string };
function where(f: CardFilter, extra: string[] = []) {
  const w = [...extra];
  const p: string[] = [];
  if (f.spaceId) w.push("c.space_id = ?"), p.push(f.spaceId);
  if (f.createdThrough) w.push("c.created_at <= ?"), p.push(f.createdThrough);
  if (f.goalId) {
    // Moving a goal leaves its old cards in their original space.
    w.push("c.goal_id = ?", "c.space_id = (select space_id from learn_goals where id = ? and user_id = ?)");
    p.push(f.goalId, f.goalId, f.userId);
  }
  w.push("c.user_id = ?"), p.push(f.userId);
  return { sql: `where ${w.join(" and ")}`, params: p };
}

export async function dueCards(app: App, filter: CardFilter, limit = 50, dueBy = now()) {
  const w = where(filter, ["suspended = 0", "due_at <= ?"]);
  return (await all<Row>(app.db, `select * from cards c ${w.sql} order by due_at limit ?`, dueBy, ...w.params, limit)).map(toCard);
}

export async function listCards(app: App, filter: CardFilter, limit = 1000, offset = 0) {
  const w = where(filter);
  return (await all<Row>(app.db, `select * from cards c ${w.sql} order by created_at desc, id desc limit ? offset ?`, ...w.params, limit, offset)).map(toCard);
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

export async function studyStats(app: App, f: CardFilter, dueBy = now()) {
  const filter = where(f);
  const counts = (await one<{ total: number; due: number }>(app.db,
    `select count(*) total, count(case when suspended=0 and due_at <= ? then 1 end) due from cards c ${filter.sql}`, dueBy, ...filter.params))!;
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
  // Count calendar dates. A local day can last 23 or 25 hours.
  const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone });
  const dayset = new Set(reviews.map(r => calendar.format(Date.parse(r.at))));
  const today = Date.parse(calendar.format(Date.now()));
  let streak = 0;
  for (let d = today; dayset.has(new Date(d).toISOString().slice(0, 10)); d -= 86400_000) streak++;
  const cards = (await all<Row>(app.db, `select * from cards c ${f.sql}`, ...f.params)).map(toCard);
  const weak = cards.filter((c) => c.lapses >= 2).sort((a, b) => b.lapses - a.lapses).slice(0, 15);
  const mature = cards.filter((c) => c.state === 2 && c.reps >= 4).length;
  return { reviews: reviews.length, recall, streak, cards: cards.length, mature, weak: weak.map((c) => ({ id: c.id, front: c.front, lapses: c.lapses })) };
}
