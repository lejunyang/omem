import { seqFilter } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { runAudience } from "../../kernel/identity/permissions.ts";
import { visibleProposalSource } from "../profiles/proposals/list.ts";
import { profileBodyVersion } from "../profiles/proposals/store.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { all } from "../../core/db.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { toAsk } from "../../kernel/asks/asks.ts";
import { addressedTo } from "../../kernel/asks/recipients.ts";
import { channelOf } from "../../kernel/channels/registry.ts";
import { plainText } from "../search/present.ts";
import { CHANGE_COLS, type changeLite } from "./changes/changes.ts";
import type { Item } from "./store.ts";
import { fingerprint, mayPropose } from "./choices.ts";
import { personStagesFor } from "../../loops/flows/people.ts";

export type PendingAction = {
  id: string;
  via: "ask" | "stage" | "change" | "draft" | "profile" | "item-update";
  group: "ask" | "approve" | "work" | "propose" | "reply";
  label: string;
  title: string;
  itemId?: string; lineId?: string; lineTitle?: string; askId?: string;
  proposal?: { kind: "item.update"; id: string };
  href: string; count?: number; createdAt: string; deadline?: string;
};

function titleOf(text: string) {
  const paragraph = text.trim().split(/\r?\n\s*\n/, 1)[0];
  const plain = plainText(paragraph);
  return plain.match(/^.*?(?:[。！？!?]|\.(?=\s|$)|$)/)?.[0] ?? plain;
}

const askCategories: Record<string, [PendingAction["group"], string]> = {
  "skill-share": ["propose", "技能提议"],
  "item-deadline-check": ["work", "临期预查"],
  "today": ["propose", "今天"], "line-propose": ["propose", "工作线"], "line-next": ["propose", "下一步"], "line-end": ["propose", "工作线"],
  "item-step": ["work", "下一步"], "item-follow": ["propose", "变化"], "flow-stage": ["work", "流程"], "flow-reconcile-step": ["work", "流程"], "flow-save": ["propose", "流程"], "flow-auto-start": ["work", "流程"],
  "situation-enable": ["propose", "持续跟进"], "situation-teach": ["propose", "持续跟进"], "situation-teach-edit": ["propose", "持续跟进"],
  "rule-enable": ["propose", "规则"], "reply-promote": ["propose", "回复"], "approval-promote": ["propose", "授权"],
  "flow-gate-promote": ["propose", "授权"], "study-plan": ["work", "研究"],
};

function askCategory(ask: ReturnType<typeof toAsk>): [PendingAction["group"], string] {
  if (ask.kind === "approval") return ["approve", "审批"];
  if (ask.handler && askCategories[ask.handler]) return askCategories[ask.handler];
  if (ask.handler && /^(code-|review-|work-deliver|design-confirm)/.test(ask.handler)) return ["work", "编码"];
  return ask.kind === "suggestion" ? ["propose", "提议"] : ["ask", "提问"];
}

/** The person's spaces as a `scope` CTE: `visible(col)` keeps rows outside them out. */
async function scoped(app: App, userId: string) {
  const spaces = await accessibleSpaces(app, userId);
  const visible = (column: string) => spaces ? `(${column} is null or ${column} in (select value from scope))` : "1";
  const rows = <T>(sql: string, ...params: (string | number)[]) => all<T>(app.db, `with recursive scope as (select value from json_each(?)) ${sql}`, JSON.stringify(spaces), ...params);
  return { spaces, visible, rows };
}

export type PendingMetric = { id: string; name: string; why: string; unit: string; itemId: string | null; at: string };

/** The metrics agents proposed that wait for the person (the data page's “等你确认”), newest first. */
export async function pendingMetrics(app: App, userId: string, limit = 100): Promise<PendingMetric[]> {
  const { visible, rows } = await scoped(app, userId);
  // A proposal the person put off (以后再说) or said no to in another place stays out until that runs out (items/choices.ts).
  return (await seqFilter(await rows<PendingMetric & { q: string }>(
    `select m.id,m.name,coalesce(m.why,'') why,coalesce(m.unit,'') unit,i.id itemId,m.created_at at,coalesce(m.query,'') q from metrics m left join listen_contexts l on l.id=m.context_id
     left join items i on i.id=coalesce(m.item_id,l.item_id) left join runs r on r.id=m.defined_run
     left join spaces home on home.id=m.space_id and home.kind='personal'
     where m.status='proposed' and coalesce(i.user_id,r.user_id,home.owner_id,'owner')=? and ${visible("m.space_id")}
       and ${visible("l.space_id")} and ${visible("i.space_id")} and ${visible("r.space_id")}
     order by m.created_at desc limit ?`, userId, limit), async (m) => (await mayPropose(app, userId, "metric", fingerprint(m.name), fingerprint(m.q))).ok)).map(({ q: _q, ...m }) => m);
}

export type PendingProfileProposal = { id: string; target: string; kind: "prompt" | "skill" | "settings"; title: string; reason: string; at: string; noticedAt: string | null };

/** What profile reviews proposed for the owner's agents and roles (agents/proposals.ts), oldest notice first, then newest. Only the owner's. */
export async function pendingProfileProposals(app: App, userId: string, limit = 100): Promise<PendingProfileProposal[]> {
  if (userId !== OWNER) return [];
  const { visible, rows } = await scoped(app, userId);
  const source = visibleProposalSource(await runAudience(app, userId));
  // Put off or said no to in another place (items/choices.ts): left out until that runs out or the change reads differently.
  return (await seqFilter(await rows<PendingProfileProposal & { body: string }>(`select p.id,p.target,p.kind,p.title,coalesce(p.reason,'') reason,p.created_at at,p.expiry_notice_at noticedAt,p.body
    from profile_proposals p left join runs r on r.id=p.run_id
    where p.status='pending' and p.kind!='share' and coalesce(r.user_id,'owner')=? and ${visible("r.space_id")} and ${source.sql}
    order by p.expiry_notice_at is null, p.created_at desc limit ?`, userId, ...source.params, limit), async (p) => (await mayPropose(app, userId, "profile", `${p.target}:${p.kind}:${fingerprint(p.title)}`, profileBodyVersion(p.kind, p.body))).ok)).map(({ body: _b, ...p }) => p);
}

/**
 * What waits for the person: questions and approvals somebody or some work is waiting on. What the
 * assistant handles by default is not here, so the list does not pile up with things nobody has to answer:
 * items it follows by itself (items/auto.ts; on the items page), metrics agents proposed (data/metrics.ts;
 * on the data page), progress another space's 整理 found for one of the owner's items
 * (items/update-proposals.ts; merged by the host), and the reply chips under an answer (a `suggestion`
 * nobody's work waits on).
 * Both endpoints use these same visible source rows, including the per-change card association.
 */
export async function pendingView(app: App, userId: string) {
  const { spaces, visible, rows } = await scoped(app, userId);
  const itemOwner = "coalesce(i.user_id,'owner') = ?";
  // Not a change the assistant made to its own ways (agents/behavior-changes.ts): it stands unless taken back, so nothing waits on the person.
  const askRows = await seqFilter(await rows<Parameters<typeof toAsk>[0] & { itemId: string | null; deadline: string | null }>(
    `select a.*, i.id itemId, coalesce(json_extract(a.context,'$.deadline'),json_extract(a.context,'$.expiresAt')) deadline
     from asks a left join runs r on r.id=coalesce(a.run_id,json_extract(a.context,'$.runId')) left join conversations t on t.id=a.conversation_id
     left join items i on i.id=coalesce(json_extract(a.context,'$.itemId'),json_extract(a.context,'$.lineId'),json_extract(r.input,'$.itemId'),json_extract(r.input,'$.lineState'))
     where a.status='pending' and (a.user_id=? or a.id in (select ask_id from ask_other_recipients where user_id=?))
       and (i.id is null or ${itemOwner} or json_extract(a.context,'$.person')=?)
       and json_extract(a.context,'$.codeQuestionWorkId') is null
       and coalesce(json_extract(a.context,'$.handler'),'')!='behavior-change'
       and not (a.kind='suggestion' and json_extract(a.context,'$.handler') is null)
       and (coalesce(json_extract(a.context,'$.handler'),'')!='item-step' or i.status not in ('done','cancelled','expired')) and ${visible("i.space_id")}
       and ${visible("r.space_id")} and ${visible("t.space_id")} and ${visible("json_extract(a.context,'$.spaceId')")}
       and ${visible("json_extract(a.context,'$.repo')")}
       ${spaces ? `and (coalesce(json_extract(a.context,'$.handler'),'') not in ('line-next','line-propose') or not exists (
         select 1 from (
           select n.item_id id from json_each(a.context,'$.next') refs join item_next n on n.id=refs.value
           union all select json_extract(l.value,'$.id') from json_each(a.context,'$.lines') l
           union all select ref.value from json_each(a.context,'$.proposals') p join json_each(p.value,'$.items') ref
         ) linked join items related on related.id=linked.id
         where related.user_id!=a.user_id or related.space_id not in (select value from scope)
       ))` : ""}
     order by a.created_at desc, a.id limit 100`, userId, userId, userId, userId), row => addressedTo(app, row, userId));
  const actions: PendingAction[] = [];
  // An item opens on its work page for whoever may open the work pages (their own lines there), else on 事项.
  const workPage = userId === OWNER || !!(await capabilityAccess(app, userId)).range("work.view")?.length;
  function add(via: PendingAction["via"], key: string, group: PendingAction["group"], label: string, title: string, createdAt: string,
    extra: Partial<Pick<PendingAction, "itemId" | "lineId" | "lineTitle" | "askId" | "href" | "count" | "deadline" | "proposal">> = {}) {
    actions.push({ id: `${via}:${key}`, via, group, label, title: titleOf(title), createdAt,
      href: extra.itemId ? `#/${workPage ? "work" : "items"}/${encodeURIComponent(extra.itemId)}` : "#/work", ...extra });
  }
  const asks = askRows.map(row => toAsk(row, userId));
  const askIds = new Set(asks.map(a => a.id));
  for (const [n, ask] of asks.entries()) {
    const { itemId, deadline } = askRows[n];
    const [group, label] = askCategory(ask);
    add("ask", ask.id, group, label, ask.stageCard ? `${ask.stageCard.title} · ${ask.stageCard.itemTitle}` : ask.question, ask.createdAt, { askId: ask.id, href: ask.stageCard ? `#${ask.stageCard.flowUrl.split("#").at(-1)}` : `#/ui/${ask.id}`, ...(itemId && { itemId }), ...(deadline && { deadline }) });
  }

  // A stage a named person holds waits on them, not on the item's owner (loops/flows/people.ts).
  const gates = (await rows<{ itemId: string; title: string; flowName: string; stageId: string; name: string; state: string; since: string; askId: string | null }>(
    `select i.id itemId, i.title, json_extract(f.definition,'$.name') flowName, s.stage_id stageId,
       json_extract(d.value,'$.name') name, s.state, s.since, s.ask_id askId
     from item_stages s join items i on i.id=s.item_id join item_flows f on f.item_id=s.item_id
     join json_each(f.definition,'$.stages') d on json_extract(d.value,'$.id')=s.stage_id
     where f.ended_at is null and ${itemOwner} and ${visible("i.space_id")}
       and (s.state='gated' or s.waiting_on='owner' or (s.state='doing' and s."by"='owner')) and (s.assignee is null or s.waiting_on='owner')
     order by s.since limit 100`, userId))
    .map(r => ({ itemId: r.itemId, title: r.title, flowName: r.flowName ?? "", stage: { id: r.stageId, name: r.name ?? r.stageId, state: r.state }, since: r.since, askId: r.askId, assigned: false }));
  // Stages handed to them on someone else's item: theirs to do, to let start or to check.
  for (const p of await personStagesFor(app, userId)) if (p.itemOwner !== userId)
    gates.push({ itemId: p.itemId, title: p.itemTitle, flowName: p.flowName, stage: { id: p.stageId, name: p.stageName, state: p.state }, since: p.since, askId: p.askId, assigned: true });
  for (const g of gates) if ((!g.askId || !askIds.has(g.askId)) && !actions.some(a => a.via === "ask" && a.href === `#/items/${g.itemId}/flow?stage=${encodeURIComponent(g.stage.id)}`))
    add("stage", `${g.itemId}:${g.stage.id}`, "work", "流程", `${g.title} · ${g.stage.name}`, g.since, { itemId: g.itemId, ...(g.assigned ? { href: `#/items/${encodeURIComponent(g.itemId)}/flow?stage=${encodeURIComponent(g.stage.id)}` } : {}) });

  const changes = await rows<Parameters<typeof changeLite>[1]>(`select ${CHANGE_COLS} from item_changes c join items i on i.id=c.item_id
    where c.status='asked' and ${itemOwner} and ${visible("i.space_id")}
    and (c.ask_id is null or c.ask_id not in (select value from json_each(?))) order by c.at desc limit 100`, userId, JSON.stringify([...askIds]));
  for (const c of changes) add("change", c.id, "propose", "变化", c.summary, c.at, { itemId: c.item_id });

  // The owner's are merged by the host as they come (items/update-proposals.ts); a member's still wait for a look.
  const updates = await rows<{ id: string; itemId: string; note: string; at: string }>(
    `select p.id,p.item_id itemId,p.note,p.created_at at from item_update_proposals p join items i on i.id=p.item_id
     where p.status='pending' and p.user_id=? and ${itemOwner} and ${visible("p.from_space")} and ${visible("i.space_id")}
     order by p.created_at desc limit 100`, userId, userId);
  for (const p of updates) add("item-update", p.id, "propose", "更新", p.note, p.at, { itemId: p.itemId, proposal: { kind: "item.update", id: p.id } });

  const itemIds = [...new Set(actions.map(a => a.itemId).filter(Boolean))];
  const roots = new Map((await rows<{ seed: string; id: string; title: string }>(`, ancestors(seed,id,title,parent,depth) as (
    select i.id,i.id,i.title,i.parent_id,0 from json_each(?) seed join items i on i.id=seed.value
    union all select a.seed,i.id,i.title,i.parent_id,a.depth+1 from ancestors a join items i on i.id=a.parent
      where a.depth<10 and ${itemOwner} and ${visible("i.space_id")}
    ) select seed,id,title from ancestors order by depth`, JSON.stringify(itemIds), userId)).map(r => [r.seed, { id: r.id, title: r.title }]));
  for (const a of actions) {
    const root = roots.get(a.itemId ?? "");
    if (root) Object.assign(a, { lineId: root.id, lineTitle: root.title });
  }

  let drafts = 0;
  if (userId === OWNER) {
    const draftSince = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const cards = await rows<{ purpose: string; at: string; count: number }>(`select purpose,max(at) at,count(*) count from (
      select c.purpose,c.created_at at from card_interactions c left join runs r on r.id=c.run_id left join conversations t on t.id=c.conversation_id
      where c.status='open' and c.purpose in ('draft','watch-draft','meeting-answer')
        and c.created_at >= ? and coalesce(json_extract(c.payload,'$.reviewerId'),r.user_id,t.user_id,'owner')=? and ${visible("r.space_id")} and ${visible("t.space_id")}
      union all
      select json_extract(a.context,'$.handler'),c.created_at from asks a join card_interactions c on c.purpose='ask' and json_extract(c.payload,'$.askId')=a.id
        left join runs r on r.id=c.run_id left join conversations t on t.id=c.conversation_id
      where a.status='pending' and json_extract(a.context,'$.handler') in ('draft','mention-reply','watch-draft','meeting-answer') and c.status='open'
        and c.created_at >= ? and coalesce(r.user_id,t.user_id,'owner')=? and ${visible("r.space_id")} and ${visible("t.space_id")}
      order by at desc limit 100) group by purpose`, draftSince, userId, draftSince, userId);
    for (const c of cards) {
      drafts += c.count;
      add("draft", c.purpose, "reply", "草稿", `${c.count} 条回复草稿在飞书里等你点发送`, c.at, { count: c.count, href: channelOf(app, "lark")?.botLink?.() ?? "#/work" });
    }
    const profiles = await pendingProfileProposals(app, userId);
    if (profiles.length) add("profile", "pending", "propose", "档案", `${profiles.length} 个档案或角色修改等确认`, profiles.reduce((a, p) => (p.at > a ? p.at : a), ""), { count: profiles.length, href: "#/agents?tab=agents" });
  }
  const pending = actions.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  // `candidates`: kept for the pages that read it; what the assistant follows by itself waits for nobody.
  return { pending, asks: asks.filter(a => a.kind !== "suggestion"), candidates: [] as Item[], changes, gates, drafts, roots };
}

export async function pendingActions(app: App, userId: string) {
  return (await pendingView(app, userId)).pending;
}
