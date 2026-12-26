import { seqMap, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { one, run } from "../../../core/db.ts";
import { ACCOUNT_USE_LABEL, assistOn, ownerAssist, ownerSaysOff, selfAssist, setAssist, todayAtFor } from "../../../kernel/identity/member-assist.ts";
import { activeUser, findUser, listUsers, OWNER } from "../../../core/users.ts";
import { channelDirectId } from "../../../kernel/identity/channel-ids/channel-points.ts";
import { now, zoneMidnight, zonedParts } from "../../../core/util.ts";
import { MY_AI_ACCOUNTS, accountEntries, loggedIn, type MemberAccountUse } from "../../../kernel/agent/accounts/accounts.ts";
import { doubaoTokenSource } from "../../../adapters/backends/doubao/doubao-auth.ts";
import { backgroundShared, routineUseProblem } from "../../../kernel/agent/accounts/member-run-ai.ts";
import { sandboxSupport } from "../../../kernel/agent/sandbox/sandbox.ts";

/**
 * The routine work on a member's own lines (docs/v2/context/team-work.md 第 1 节): the daily look at where a line
 * stands, the next steps the assistant does by itself, following what its groups said, a flow's takeover
 * and its check, the wrap-up after it ended. These start models, so whose quota pays is the question. The
 * owner's lines run as they always did; a member's run only when
 *
 * - the owner turned it on for them (`members.assist`: 例行推进, off by default; core/member-assist.ts),
 * - one of the account sources the owner allows for them, in order, can take a run (`uses`): `own` their
 *   own login here on a machine that keeps member runs apart (or their own Doubao authorization), `shared`
 *   a backend nobody logs in to per person, `owner` the owner's login while his quota allows lending it
 *   (agents/accounts.ts memberAccountPlan; `shared` / `owner` follow `agents.accountIsolation` as member
 *   conversations do). Those runs carry `accountUses` and the runner keeps to them (agents/runner.ts), and
 * - fewer of them than the owner's daily cap for the person (`perDay`) were queued today; those runs carry
 *   `routine` too, which is what is counted.
 *
 * Without these, nothing is queued; the reason is kept per person and shown on their work page and under
 * 设置 → 成员. Runs the member starts by hand (更新, 就这么做) use the same sources in the same order, but
 * need neither the switch nor room under the cap, and are not counted.
 */
export type RoutineSource = { use: MemberAccountUse; label: string; ok: boolean; reason: string | null };
export type Routine = {
  on: boolean; ready: boolean; reason: string | null; skippedAt: string | null;
  /** The owner's account sources for the person, in order, and whether each can take a run now. */
  sources: RoutineSource[];
  /** The daily cap and how many routine runs were queued today. */
  perDay: number; today: number;
};

const SKIP = (userId: string) => `line_routine_skip:${userId}`;

/** Logged in to an account of their own here, on a machine that keeps member runs apart (or authorized Doubao); or why not. */
async function ownProblem(app: App, userId: string): Promise<string | null> {
  if (await seqSome(allProfiles(app.config), async (p) => p.transport === "doubao" && await doubaoTokenSource(app, userId, p))) return null;
  const support = sandboxSupport();
  if (!support.ok) return `这台机器不能把成员的运行和本人的隔开（${support.reason ?? "没有沙箱"}）`;
  if (!await seqSome(accountEntries(app), (e) => loggedIn(app, userId, e.id))) return `还没有登录自己的 AI 账号（在 ${MY_AI_ACCOUNTS} 登录）`;
  return null;
}

const sourceProblem = async (app: App, userId: string, use: MemberAccountUse) => use === "own" ? await ownProblem(app, userId) : await routineUseProblem(app, userId, use);

const sourcesText = (list: { use: MemberAccountUse; reason: string | null }[]) => list.map((s) => `${ACCOUNT_USE_LABEL[s.use]}（${s.reason}）`).join("；");

/**
 * Why none of the account sources the owner allows for this member can take a run now, or null when one
 * can (the owner: always null). Stops at the first that can.
 */
export async function accountProblem(app: App, userId: string): Promise<string | null> {
  if (userId === OWNER) return null;
  const tried: { use: MemberAccountUse; reason: string | null }[] = [];
  for (const use of ownerAssist(app, userId).uses) {
    const reason = await sourceProblem(app, userId, use);
    if (!reason) return null;
    tried.push({ use, reason });
  }
  return `本人给的 AI 账号来源按顺序都用不了：${sourcesText(tried)}`;
}

/** The start of today in the owner's time zone. */
const dayStart = (app: App, at = new Date()) => zoneMidnight(zonedParts(at, app.config.timezone).date, app.config.timezone).toISOString();

/** How many routine runs were queued for this person today (index runs_routine). */
export async function routineToday(app: App, userId: string, at = new Date()) {
  return (await one<{ n: number }>(app.db, "select count(*) n from runs where user_id = ? and created_at >= ? and json_extract(input, '$.routine') is not null", userId, dayStart(app, at)))?.n ?? 0;
}

const capText = (today: number, perDay: number) => `今天的例行推进已经排了 ${today} 次，到了每天 ${perDay} 次的上限`;

export async function lineRoutine(app: App, userId: string): Promise<Routine> {
  if (userId === OWNER) return { on: true, ready: true, reason: null, skippedAt: null, sources: [], perDay: 0, today: 0 };
  const u = await findUser(app, userId);
  const a = ownerAssist(app, userId);
  const skipped = (await one<{ value: string }>(app.db, "select value from kv where key = ?", SKIP(userId)))?.value ?? null;
  const skippedAt = skipped ? (JSON.parse(skipped) as { at?: string }).at ?? null : null;
  const sources = await seqMap(a.uses, async (use) => { const reason = await sourceProblem(app, userId, use); return { use, label: ACCOUNT_USE_LABEL[use], ok: !reason, reason }; });
  const today = await routineToday(app, userId);
  const base = { on: a.routine, skippedAt, sources, perDay: a.perDay, today };
  if (!u || u.disabledAt || u.status !== "active") return { ...base, ready: false, reason: "这个账号不能用" };
  if (!a.routine) return { ...base, ready: false, reason: "例行推进没打开（本人在 设置 → 成员 里打开）" };
  if (!sources.some((s) => s.ok)) return { ...base, ready: false, reason: `本人给的 AI 账号来源按顺序都用不了：${sourcesText(sources)}` };
  if (today >= a.perDay) return { ...base, ready: false, reason: capText(today, a.perDay) };
  return { ...base, ready: true, reason: null };
}

/** Why the host may not queue routine work on this member's line now, or null. Cheaper than lineRoutine: stops at the first answer. */
async function routineBlock(app: App, userId: string): Promise<{ on: boolean; reason: string | null }> {
  const u = await findUser(app, userId);
  const a = ownerAssist(app, userId);
  if (!u || u.disabledAt || u.status !== "active") return { on: a.routine, reason: "这个账号不能用" };
  if (!a.routine) return { on: false, reason: "例行推进没打开" };
  const today = await routineToday(app, userId);
  if (today >= a.perDay) return { on: true, reason: capText(today, a.perDay) };
  return { on: true, reason: await accountProblem(app, userId) };
}

/**
 * Whether the host may start routine work on this person's line now. When not, the reason is kept for
 * their work page (once per reason a day is enough: the row is overwritten).
 */
export async function mayRunRoutine(app: App, userId: string): Promise<boolean> {
  if (userId === OWNER) return true;
  const r = await routineBlock(app, userId);
  if (!r.reason) return true;
  if (r.on) await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", SKIP(userId), JSON.stringify({ at: now(), reason: r.reason }));
  return false;
}

/** What a routine run the host queues on this person's line carries (nothing for the owner's). */
export function routineRunInput(app: App, userId: string): { routine?: true; accountUses?: MemberAccountUse[] } {
  return userId === OWNER ? {} : { routine: true, accountUses: ownerAssist(app, userId).uses };
}

/** 看线的角色（主助手）配置的共享后端现在能不能替这位成员跑（accounts/member-run-ai.ts，和成员名下的后台任务同一套）。 */
export const sharedBackend = async (app: App, userId: string) => !!(await backgroundShared(app, userId, "assistant", undefined, () => true))?.profile;

/**
 * 能不能替线的主人看一眼共同的线（docs/v2/restructure/team-pmo.md 3.1）。例行推进开着时和他自己的线一样；没开也能看，
 * 只要有共享后端可用：这一眼是为大家看的，不花他自己的额度。每天的次数上限照旧。
 */
export async function mayLookAtShared(app: App, userId: string): Promise<boolean> {
  return await mayRunRoutine(app, userId) ||
    activeUser(await findUser(app, userId)) && await routineToday(app, userId) < ownerAssist(app, userId).perDay && await sharedBackend(app, userId);
}

/** 这样的一眼带什么：同例行推进。他的例行推进没开时只许用共享后端，不退回他自己的账号。 */
export function sharedLookInput(app: App, userId: string): ReturnType<typeof routineRunInput> {
  const input = routineRunInput(app, userId);
  return input.routine && !ownerAssist(app, userId).routine ? { ...input, accountUses: ["shared"] } : input;
}

/** What a run the member starts by hand on their line (更新, 就这么做) carries: the same sources, not counted. */
export function byHandRunInput(app: App, userId: string): { accountUses?: MemberAccountUse[] } {
  return userId === OWNER ? {} : { accountUses: ownerAssist(app, userId).uses };
}

/**
 * One member's 成员的助手 as pages show it (设置 → 成员, their account page): what the owner set for them
 * (`override`) over the defaults (`effective`), what they switched themselves (`self`), whether push and the
 * daily card are on now and whether they could turn them on, where the card goes, and the routine's state.
 */
export async function assistView(app: App, userId: string) {
  const lark = !!await channelDirectId(app, "lark", userId);
  return {
    override: app.config.members.assist.people[userId] ?? {},
    effective: ownerAssist(app, userId),
    self: await selfAssist(app, userId),
    push: { on: await assistOn(app, userId, "push"), locked: ownerSaysOff(app, userId, "push"), lark },
    today: { on: await assistOn(app, userId, "today"), locked: ownerSaysOff(app, userId, "today"), at: todayAtFor(app, userId), lark },
    routine: await lineRoutine(app, userId),
    noticesPerDay: app.config.notify.perDay,
  };
}

/** 设置 → 成员 → 成员的助手: the defaults, the overrides and each member's view. */
export async function membersAssist(app: App) {
  const a = app.config.members.assist;
  const members = (await listUsers(app)).filter((u) => u.id !== OWNER && u.role !== "owner" && u.kind === "person" && !u.disabledAt);
  return { defaults: a.defaults, people: a.people, ownerTodayAt: todayAtFor(app, OWNER), members: await seqMap(members, async (u) => ({ id: u.id, name: u.name, ...await assistView(app, u.id) })) };
}

/** The owner turns the routine on or off for a member (their override in `members.assist`). */
export async function setLineRoutine(app: App, userId: string, on: boolean) {
  if (userId === OWNER) return lineRoutine(app, userId);
  await setAssist(app, { people: { [userId]: { routine: on } } });
  if (!on) await run(app.db, "delete from kv where key = ?", SKIP(userId));
  return lineRoutine(app, userId);
}
