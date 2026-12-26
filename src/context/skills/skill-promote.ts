import { seqMap, seqReduce } from "../../core/seq.ts";
import { createHash } from "node:crypto";
import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { accessibleSpaces, activeUser, listUsers, nameForOthers, OWNER, personalSpaceId, userName } from "../../core/users.ts";
import { json, zonedParts } from "../../core/util.ts";
import { listPersonalSkills, mayOwnSkills } from "./personal-skills.ts";
import { recordDiscovery } from "../../kernel/proposals/service.ts";
import { GROUP_ID, loadSkillGroups, skillEnabled } from "./skill-groups.ts";
import { skillTextVectors } from "./skill-suggest.ts";
import { listSkills, skillsOutsideScope } from "../../kernel/agent/prompt/specs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

type Usage = { days: Record<string, number>; runs: string[]; last: string | null };
const KEEP_DAYS = 60;
const RECENT_RUNS = 20;
const NOTICES_PER_TICK = 10;
const DAY_MS = 86_400_000;
const identity = (userId: string, name: string) => `${userId}/${name}`;
const useKey = (userId: string, name: string) => `personal-skill-use:${identity(userId, name)}`;
const kv = (app: App, key: string) => one<{ value: string }>(app.db, "select value from kv where key = ?", key);
// Update first, insert when there was nothing to update: plain SQL on both databases.
const setKv = async (app: App, key: string, value: string) => {
  if (!(await run(app.db, "update kv set value = ? where key = ?", value, key)).changes) await run(app.db, "insert into kv(key,value) values(?,?)", key, value);
};
const readUsage = async (app: App, key: string) => json<Usage>((await kv(app, key))?.value, { days: {}, runs: [], last: null });
const dayOf = (app: App, at: Date) => zonedParts(at, app.config.timezone).date;
// Shift a calendar date, not an instant in the configured zone (whose days can span 23 or 25 hours).
const firstDay = (day: string, days: number) => new Date(Date.parse(day) - (days - 1) * DAY_MS).toISOString().slice(0, 10);

/** Count a read of one personal skill once per recent run. The caller has already resolved the skill. */
export async function notePersonalSkillRead(app: App, userId: string, name: string, runId: string | null | undefined): Promise<void> {
  if (!runId) return;
  const key = useKey(userId, name);
  const usage = await readUsage(app, key);
  if (usage.runs.includes(runId)) return;
  const at = new Date();
  const today = dayOf(app, at), first = firstDay(today, KEEP_DAYS);
  usage.days[today] = (usage.days[today] ?? 0) + 1;
  for (const day of Object.keys(usage.days)) if (day < first) delete usage.days[day];
  usage.runs = [...usage.runs, runId].slice(-RECENT_RUNS);
  usage.last = at.toISOString();
  await setKv(app, key, JSON.stringify(usage));
}

async function useInWindow(app: App, userId: string, name: string, today: string, days: number) {
  const usage = await readUsage(app, useKey(userId, name));
  const first = firstDay(today, days);
  let runs = 0;
  for (const [day, count] of Object.entries(usage.days)) if (day >= first && day <= today) runs += count;
  return { runs, lastAt: runs ? usage.last : null };
}

/** Count runs in a window of calendar days ending today in the configured time zone. */
export async function personalSkillUse(app: App, userId: string, name: string, days = app.config.agents.skillPromote.usedDays): Promise<{ runs: number; lastAt: string | null }> {
  return useInWindow(app, userId, name, dayOf(app, new Date()), days);
}

type PersonalEntry = { userId: string; name: string; description: string };
export type PromoteHint =
  | { kind: "used"; userId: string; name: string; runs: number; lastAt: string }
  | { kind: "alike"; skills: PersonalEntry[]; score: number }
  | { kind: "team-alike"; userId: string; name: string; team: string; score: number };

async function personalCatalog(app: App) {
  return (await listUsers(app)).filter(user => user.kind === "person" && activeUser(user)).map(user => ({
    user,
    skills: GROUP_ID.test(user.id) ? listPersonalSkills(app, user.id).filter(s => !s.shadowed) : [],
  }));
}

/** Statistics cover only the currently available personal skills. */
export async function personalSkillStats(app: App): Promise<{ userId: string; name: string; skills: number; runs30: number }[]> {
  const today = dayOf(app, new Date());
  return seqMap(await personalCatalog(app), async ({ user, skills }) => ({
    userId: user.id, name: user.name, skills: skills.length,
    runs30: await seqReduce(skills, async (sum, { name }) => sum + (await useInWindow(app, user.id, name, today, 30)).runs, 0),
  }));
}

const skillText = ({ name, description }: { name: string; description: string }) => `${name}：${description}`;

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? Math.min(1, dot / Math.sqrt(aa * bb)) : -1;
}

function alikeSkills(skills: PersonalEntry[], score: (i: number, j: number) => number, threshold: number): PromoteHint[] {
  const parent = skills.map((_, i) => i);
  const best = skills.map(() => -1);
  function root(i: number) {
    while (parent[i] !== i) {
      i = parent[i] = parent[parent[i]];
    }
    return i;
  }
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      if (skills[i].userId === skills[j].userId) continue;
      const s = score(i, j);
      if (s < threshold) continue;
      const a = root(i), b = root(j);
      parent[b] = a;
      best[a] = Math.max(best[a], best[b], s);
    }
  }
  const groups = new Map<number, PersonalEntry[]>();
  skills.forEach((skill, i) => {
    const id = root(i);
    if (best[id] < threshold) return;
    const group = groups.get(id);
    if (group) group.push(skill);
    else groups.set(id, [skill]);
  });
  return [...groups].map(([id, group]) => ({ kind: "alike", skills: group, score: best[id] }));
}

/** Current hints whether or not the nightly task has already sent them. */
export async function promoteHints(app: App): Promise<PromoteHint[]> {
  const { usedDays, usedRuns, alike } = app.config.agents.skillPromote;
  const personal = (await personalCatalog(app)).flatMap(({ skills }) => skills.map(({ userId, name, description }) => ({ userId, name, description })));
  if (!personal.length) return [];
  const used: PromoteHint[] = [];
  const today = dayOf(app, new Date());
  for (const { userId, name } of personal) {
    if (userId === OWNER) continue;
    const { runs, lastAt } = await useInWindow(app, userId, name, today, usedDays);
    if (runs >= usedRuns && lastAt) used.push({ kind: "used", userId, name, runs, lastAt });
  }

  const groups = loadSkillGroups(app);
  const team = listSkills(app).filter(s => skillEnabled(groups, s.name));
  const sourceSpaces = [...new Set([personalSpaceId(OWNER), ...personal.map(s => personalSpaceId(s.userId))])];
  const vectors = await skillTextVectors(app, [...personal, ...team].map(skillText), sourceSpaces);
  if (!vectors) return used;
  const personalVectors = personal.map(s => vectors.get(skillText(s))!);
  const alikeHints = alikeSkills(personal, (i, j) => cosine(personalVectors[i], personalVectors[j]), alike);
  const teamVectors = team.map(s => ({ name: s.name, vector: vectors.get(skillText(s))! }));
  const teamHints: PromoteHint[] = [];
  const outside = new Map<string, Set<string>>();
  if (team.length) for (const [i, { userId, name }] of personal.entries()) {
    let hidden = outside.get(userId);
    if (!hidden) {
      hidden = await skillsOutsideScope(app, undefined, await accessibleSpaces(app, userId));
      outside.set(userId, hidden);
    }
    let closest: { name: string; score: number } | undefined;
    for (const candidate of teamVectors) {
      if (hidden.has(candidate.name)) continue;
      const score = cosine(personalVectors[i], candidate.vector);
      if (score >= alike && (!closest || score > closest.score)) closest = { name: candidate.name, score };
    }
    if (closest) teamHints.push({ kind: "team-alike", userId, name, team: closest.name, score: closest.score });
  }
  return [...alikeHints, ...used, ...teamHints];
}

async function noticeOf(app: App, hint: PromoteHint) {
  if (hint.kind === "alike") {
    const ids = hint.skills.map(s => identity(s.userId, s.name)).sort();
    const members = new Map(await seqMap([...new Set(hint.skills.map(s => s.userId))].sort(), async id => [id, await userName(app, id)]));
    const [first, second] = members.values();
    const title = members.size === 2 ? `${first}和${second}各有一个相近的个人技能` : `${first}、${second}等 ${members.size} 人有相近的个人技能`;
    const lines = hint.skills.map(s => `- ${members.get(s.userId)}的「${s.name}」：${s.description}`);
    return {
      key: `personal-skill-alike:${createHash("sha1").update(ids.join("|")).digest("hex")}`, userId: OWNER, title,
      body: `${lines.join("\n")}\n\n你可以请其中一位提给团队，也可以先合成一份草稿，再请每个人确认。`,
      link: "#/settings?tab=members",
    };
  }
  const { userId, name } = hint, id = identity(userId, name);
  if (hint.kind === "used") return {
    key: `personal-skill-asked:${id}`, userId,
    title: `你的技能「${name}」最近 ${app.config.agents.skillPromote.usedDays} 天用了 ${hint.runs} 次，要不要提给团队？`,
    body: `${await nameForOthers(app, OWNER)}或管理员采纳后，它就会变成团队技能。你可以在技能页的“我的”里点“提给团队”，也可以直接对助手说。`,
    link: `#/agents?tab=skills&mine=${name}`,
  };
  return {
    key: `personal-skill-team:${id}/${hint.team}`, userId,
    title: `团队里已经有和你的技能「${name}」相近的「${hint.team}」`,
    body: `你可以直接用团队的技能。想改它的做法就对助手说，助手会留一条提议给${await nameForOthers(app, OWNER)}看。`,
    link: `#/agents?tab=skills&mine=${name}`,
  };
}

/** Send at most ten new notices, with nominations ahead of usage and team alternatives. */
export async function promoteTick(app: App): Promise<PromoteHint[]> {
  // Called from the core's nightly profile-review schedule: with the skills module off, nothing is offered.
  if (!moduleEnabled("skills") || !app.config.agents.skillPromote.enabled) return [];
  const hints = await promoteHints(app);
  if (!app.config.agents.skillPromote.enabled) return [];
  const sent: PromoteHint[] = [];
  for (const hint of hints) {
    const { key, ...notice } = await noticeOf(app, hint);
    if (await kv(app, key)) continue;
    if (hint.kind === "used" && await mayOwnSkills(app, hint.userId)) {
      await recordDiscovery(app, { kind: "skill.hint", ownerId: hint.userId,
        input: { name: hint.name, runs: hint.runs, days: app.config.agents.skillPromote.usedDays } });
    }
    const n = await notify(app, { ...notice, urgency: "later" });
    await setKv(app, key, n.at);
    sent.push(hint);
    if (sent.length >= NOTICES_PER_TICK) break;
  }
  return sent;
}
