import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { isClosed } from "../items/store.ts";
import { peopleScores } from "../work/work-state-job.ts";
import { PEOPLE_DIR, WORK_STATE_SPACE } from "../work/work-state.ts";
import { personKey, personOfPage, profileFacts, STALE_AFTER_DAYS } from "./profiles.ts";

/**
 * How much of the chats and people that matter have a profile, and how fresh it is (counts only, no
 * names), for `node scripts/profile-coverage.ts`: read-only, so it may run against a live database.
 * - active chats: group chats with at least `minMessages` messages in the last `days`; chats with
 *   findings: those 整理 has written anything about.
 * - people dealt with: those the nightly write-up picks cards for (peopleScores over `days * 2`).
 * - facts: current ones by aspect; `works_on` pointing at a closed item; stale by their aspect's time;
 *   not cited anew in `unconfirmedDays`; several subjects that turn out to be one person.
 */
export type ProfileCoverage = {
  days: number;
  chats: { active: number; activeNoPurpose: number; activeNoKind: number; activeNoProfile: number; withFindings: number; withFindingsNoPurpose: number; withFindingsNoKind: number };
  people: { dealtWith: number; withRole: number; withWorksOn: number; withAnyFact: number; withCard: number; keyedById: number };
  facts: {
    current: number; byAspect: Record<string, number>; personSubjects: number; chatSubjects: number;
    worksOn: number; worksOnWithItem: number; worksOnItemClosed: number; staleByTime: number; unconfirmed: number;
    retracted: number; revised: number; extraSubjectsForSamePerson: number;
  };
};

export async function profileCoverage(app: App, opts: { days?: number; minMessages?: number; unconfirmedDays?: number; now?: number } = {}): Promise<ProfileCoverage> {
  const days = opts.days ?? 14;
  const at = opts.now ?? Date.now();
  const since = at - days * 86400_000;
  const hasItem = (await all<{ name: string }>(app.db, "pragma table_info(profile_facts)")).some((c) => c.name === "item_id");
  const current = await all<{ subject: string; aspect: string; updated_at: string; stale_at: string | null; item_id: string | null }>(app.db,
    `select subject, aspect, updated_at, stale_at, ${hasItem ? "item_id" : "null item_id"} from profile_facts where superseded_at is null and retracted = 0`);
  const chatAspects = new Map<string, Set<string>>();
  for (const f of current) if (f.subject.startsWith("chat:")) (chatAspects.get(f.subject.slice(5)) ?? chatAspects.set(f.subject.slice(5), new Set()).get(f.subject.slice(5))!).add(f.aspect);
  const gaps = (chats: string[]) => ({
    noPurpose: chats.filter((c) => !chatAspects.get(c)?.has("purpose")).length,
    noKind: chats.filter((c) => !chatAspects.get(c)?.has("kind")).length,
    noProfile: chats.filter((c) => !chatAspects.has(c)).length,
  });

  const active = (await all<{ chat_id: string }>(app.db,
    `select m.chat_id from lark_messages m left join lark_cursors c on c.chat_id = m.chat_id
      where m.create_ms > ? and coalesce(c.kind, 'group') not in ('p2p','bot','own-bot') and m.chat_id like 'oc_%'
      group by m.chat_id having count(*) >= ?`, since, opts.minMessages ?? 5)).map((r) => r.chat_id);
  const withFindings = (await all<{ chat_id: string }>(app.db, "select distinct chat_id from source_findings where chat_id is not null and retracted = 0")).map((r) => r.chat_id);
  const a = gaps(active);
  const w = gaps(withFindings);

  const people = await peopleScores(app, at - 2 * days * 86400_000);
  const cards = new Set((await seqMap(await all<{ slug: string }>(app.db, "select slug from pages where space_id = ? and slug like ?", WORK_STATE_SPACE, `${PEOPLE_DIR}/%`), async (r) => { try { return await personOfPage(app, r.slug); } catch { return null; } })).filter(Boolean));
  let withRole = 0, withWorksOn = 0, withAnyFact = 0, withCard = 0, keyedById = 0;
  for (const p of people) {
    const key = await personKey(app, p.id);
    if (!key.includes("@")) keyedById++;
    const subject = `person:${key}`;
    const facts = await profileFacts(app, OWNER, subject);
    if (facts.length) withAnyFact++;
    if (facts.some((f) => f.aspect === "role")) withRole++;
    if (facts.some((f) => f.aspect === "works_on")) withWorksOn++;
    if (cards.has(subject)) withCard++;
  }

  const byAspect: Record<string, number> = {};
  let worksOn = 0, worksOnWithItem = 0, worksOnItemClosed = 0, staleByTime = 0, unconfirmed = 0;
  const unconfirmedBefore = at - (opts.unconfirmedDays ?? 30) * 86400_000;
  for (const f of current) {
    byAspect[f.aspect] = (byAspect[f.aspect] ?? 0) + 1;
    const t = Date.parse(f.updated_at);
    const limit = STALE_AFTER_DAYS[f.aspect];
    if (f.stale_at || (limit !== undefined && t < at - limit * 86400_000)) staleByTime++;
    if (t < unconfirmedBefore) unconfirmed++;
    if (f.aspect !== "works_on") continue;
    worksOn++;
    if (!f.item_id) continue;
    worksOnWithItem++;
    const s = (await one<{ status: string }>(app.db, "select status from items where id = ?", f.item_id))?.status;
    if (!s || isClosed(s)) worksOnItemClosed++;
  }
  const personSubjects = [...new Set(current.filter((f) => f.subject.startsWith("person:")).map((f) => f.subject))];
  const persons = new Set(await seqMap(personSubjects, (s) => personKey(app, s.slice(7))));
  return {
    days,
    chats: { active: active.length, activeNoPurpose: a.noPurpose, activeNoKind: a.noKind, activeNoProfile: a.noProfile, withFindings: withFindings.length, withFindingsNoPurpose: w.noPurpose, withFindingsNoKind: w.noKind },
    people: { dealtWith: people.length, withRole, withWorksOn, withAnyFact, withCard, keyedById },
    facts: {
      current: current.length, byAspect, personSubjects: personSubjects.length, chatSubjects: chatAspects.size,
      worksOn, worksOnWithItem, worksOnItemClosed, staleByTime, unconfirmed,
      retracted: (await one<{ n: number }>(app.db, "select count(*) n from profile_facts where retracted = 1"))!.n,
      revised: (await one<{ n: number }>(app.db, "select count(*) n from profile_facts where revises is not null and retracted = 0"))!.n,
      extraSubjectsForSamePerson: personSubjects.length - persons.size,
    },
  };
}
