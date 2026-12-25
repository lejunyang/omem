import type { App } from "../../../core/app.ts";
import { runAudience } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { profileChangeLink, visibleProposalSource } from "../../../context/profiles/proposals/list.ts";
import { decidedByCapability, notifyProfileDeciders } from "../../../context/profiles/proposals/deciders.ts";
import { all, run, withinTx } from "../../../core/db.ts";
import { isBuiltinRole } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { closeShareReview, remindShareReview } from "../../../context/skills/share/apply.ts";
import { PROPOSAL_DAYS, proposalExpiresAt } from "../../../context/profiles/proposals/store.ts";
export { PROPOSAL_DAYS, proposalExpiresAt } from "../../../context/profiles/proposals/store.ts";

/** The owner hears about it this many days before. */
export const PROPOSAL_NOTICE_DAYS = 2;


/**
 * Nightly: pending proposals older than 14 days become "expired" (they can be proposed again by a
 * later review); those that will expire within two days are announced once, in one notification.
 * Nothing expires unannounced: one past 14 days that was never announced (made before this check
 * existed, or while the service was off) is announced now and expires two days later.
 * There is no cap on how many may be pending.
 */
export async function expireProposals(app: App, at = Date.now()) {
  const cutoff = new Date(at - PROPOSAL_DAYS * 86400_000).toISOString();
  const soon = new Date(at - (PROPOSAL_DAYS - PROPOSAL_NOTICE_DAYS) * 86400_000).toISOString();
  const told = new Date(at - PROPOSAL_NOTICE_DAYS * 86400_000).toISOString();
  const keepSkill = `and not (kind = 'skill' and
    (select count(*) from replay_effects e where e.target_kind = 'skill' and e.target_id = 'proposal:' || profile_proposals.id and e.effect = 'helped' and e.status = 'applied') between 1 and ?)`;
  const keepBelow = app.config.replay.skills.adoptAfter === 0 ? 2147483647 : app.config.replay.skills.adoptAfter - 1;
  const stamp = new Date(at).toISOString();
  const expired = await withinTx(app.db, async () => {
    const count = (await run(app.db, `update profile_proposals set status = 'expired', resolved_at = ?, resolved_by = 'system' where status = 'pending' and created_at < ? and expiry_notice_at <= ? ${keepSkill}`, stamp, cutoff, told, keepBelow)).changes;
    if (count) for (const p of await all<{ id: string }>(app.db, "select id from profile_proposals where kind='share' and status='expired' and resolved_at=?", stamp))
      await closeShareReview(app, p.id, "提议已到期");
    return count;
  });
  // Announced now: two days from now at the earliest.
  const expiresOn = (created: string) => new Date(Math.max(Date.parse(proposalExpiresAt(created)), at + PROPOSAL_NOTICE_DAYS * 86400_000)).toISOString().slice(0, 10);
  const source = visibleProposalSource(await runAudience(app, (await hostAccount(app)).userId), "profile_proposals");
  const upcoming = await all<{ id: string; target: string; kind: string; title: string; created_at: string }>(
    app.db,
    `select id, target, kind, title, created_at from profile_proposals where status = 'pending' and created_at < ? and expiry_notice_at is null ${keepSkill}
      and (kind = 'share' or ${source.sql}) order by target, created_at`,
    soon, keepBelow, ...source.params,
  );
  const due = upcoming.filter(p => p.kind !== "share");
  // A team's decisions never go in the instance owner's morning card.
  for (const d of upcoming) if (d.kind === "share") await remindShareReview(app, d.id, d.title, expiresOn(d.created_at));
  const { todayOn } = await import("../../../context/items/today-time.ts");
  const label: Record<string, string> = { prompt: "提示词", skill: "技能", settings: "设置" };
  const lines = (list: typeof due) => [
    ...list.slice(0, 12).map((d) => `- ${d.target} · ${label[d.kind] ?? d.kind}：${d.title}（${expiresOn(d.created_at)} 过期）`),
    ...(list.length > 12 ? [`- 另有 ${list.length - 12} 条`] : []),
  ];
  const targets = [...new Set(due.map((d) => d.target))];
  // The owner's notice as before (with 今天 on, the morning card lists them); whoever else decides prompt and settings
  // changes hears about those, whatever 今天 says, with a link to the unified detail rather than the owner's Agent page.
  const decided = due.filter((d) => decidedByCapability(d.kind));
  if (due.length) await notifyProfileDeciders(app, {
    owner: !todayOn(app) ? {
      title: `${due.length} 条档案改进建议两天内过期`,
      body: [...lines(due), "", "要用的在「进化」页采纳；不处理的到期自动过期，之后的复盘还可能再提。"].join("\n"),
      link: `#/agents?tab=agents&${targets.length === 1 ? `${isBuiltinRole(targets[0]) ? "role" : "name"}=${encodeURIComponent(targets[0])}` : ""}`,
      urgency: "later",
    } : null,
    others: decided.length ? {
      title: `${decided.length} 条档案改动提议两天内过期`,
      body: [...lines(decided), "", "打开提议看改动前后的差异，再采纳或不采纳；不处理的到期自动过期。"].join("\n"),
      link: profileChangeLink(decided.map((d) => d.id)),
      urgency: "later",
    } : null,
  });
  for (const d of upcoming) await run(app.db, "update profile_proposals set expiry_notice_at = ? where id = ? and status = 'pending'", stamp, d.id);
  return { expired, noticed: upcoming.length };
}
