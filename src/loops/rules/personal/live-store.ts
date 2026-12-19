import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, exec, one, openSqliteFile, run, tx, type Db } from "../../../core/db.ts";
import { PERSONAL_RULE_LOCAL_DIR } from "../../../core/local-state-paths.ts";
import { newId } from "../../../core/util.ts";
import type { Project, Scope } from "./live-access.ts";

export const itemState = z.enum(["open", "waiting", "snoozed", "done", "cancelled", "expired"]);
export const liveRuleName = z.string().trim().min(1).max(100);
export const selector = z.string().trim().min(1).max(160);
export const targetStates = z.array(itemState).min(1).max(6).transform(states => [...new Set(states)]);
type ItemState = z.infer<typeof itemState>;

const SCHEMA = `
  create table if not exists permits (
    space text not null, space_born text not null, primary key (space,space_born)
  );
  create table if not exists rules (
    id text primary key, space text not null, space_born text not null,
    owner text not null, owner_born text not null, item text not null, item_born text not null,
    name text not null, statuses text not null, enabled integer not null default 0, revision integer not null default 1,
    effective_after text,
    unique (space,space_born,owner,owner_born,item,item_born)
  );
  create table if not exists inbox (
    id text primary key, rule_id text not null references rules(id) on delete cascade,
    event_at text not null, from_state text not null, to_state text not null, read_at text, cleared integer not null default 0,
    unique (rule_id,event_at,from_state,to_state)
  );
  create index if not exists inbox_rule on inbox(rule_id,id);
`;

export const hasPersonalRuleStore = (app: App) => existsSync(join(app.home, PERSONAL_RULE_LOCAL_DIR, "state.sqlite"));

// Never open/create this directory when no manager has opted in. It is outside the peer snapshot
// inputs (Main DB/library/files/runs/repos); no rule text or result enters any shared event/diagnostic.
export function withPersonalRules<T>(app: App, create: boolean, work: (db: Db) => T): T | undefined {
  const dir = join(app.home, PERSONAL_RULE_LOCAL_DIR), path = join(dir, "state.sqlite");
  if (!create && !hasPersonalRuleStore(app)) return;
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = openSqliteFile(path, { timeout: 5000 });
  try {
    return tx(db, () => {
      if (create) exec(db, SCHEMA);
      return work(db);
    });
  } finally { db.close(); }
}

const space = (p: Project) => [p.spaceId, p.spaceBorn] as const;
const own = (p: Scope) => [...space(p), p.userId, p.userBorn] as const;
export const isAllowed = (db: Db, p: Project) => !!one(db, "select 1 from permits where space=? and space_born=?", ...space(p));
export function setAllowed(db: Db, p: Project, allowed: boolean) {
  if (allowed) run(db, "insert into permits(space,space_born) values(?,?) on conflict do nothing", ...space(p));
  else {
    run(db, "delete from permits where space=? and space_born=?", ...space(p));
    run(db, "update rules set enabled=0,revision=revision+1 where space=? and space_born=? and enabled=1", ...space(p));
  }
  return { allowed };
}

type Rule = { id: string; item: string; item_born: string; name: string; statuses: string; enabled: number; revision: number };
type Preferences = { name: string; statuses: ItemState[] };
export const viewRule = (r: Rule) => ({
  id: r.id, itemId: r.item, name: r.name, statuses: targetStates.parse(JSON.parse(r.statuses)),
  enabled: r.enabled === 1, revision: r.revision,
});
export const rulesFor = (db: Db, scope: Scope) =>
  all<Rule>(db, "select id,item,item_born,name,statuses,enabled,revision from rules where space=? and space_born=? and owner=? and owner_born=? order by id", ...own(scope));
export const ownRule = (db: Db, scope: Scope, id: string) =>
  one<Rule>(db, "select id,item,item_born,name,statuses,enabled,revision from rules where space=? and space_born=? and owner=? and owner_born=? and id=?", ...own(scope), id);
export function insertRule(db: Db, scope: Scope, item: { id: string; created_at: string }, p: Preferences) {
  if (Number(one<{ n: number }>(db, "select count(*) n from rules where space=? and space_born=? and owner=? and owner_born=?", ...own(scope))?.n) >= 50) return;
  const row = { id: newId("prule"), item: item.id, item_born: item.created_at, ...p, statuses: JSON.stringify(p.statuses), enabled: 0, revision: 1 };
  if (!Number(run(db, "insert into rules(id,space,space_born,owner,owner_born,item,item_born,name,statuses) values(?,?,?,?,?,?,?,?,?) on conflict do nothing",
    row.id, ...own(scope), row.item, row.item_born, row.name, row.statuses).changes)) return;
  return viewRule(row);
}
export const updateRule = (db: Db, scope: Scope, id: string, revision: number, p: Preferences & { enabled: boolean }) =>
  Number(run(db, "update rules set name=?,statuses=?,enabled=?,effective_after=?,revision=revision+1 where space=? and space_born=? and owner=? and owner_born=? and id=? and revision=?",
    p.name, JSON.stringify(p.statuses), p.enabled ? 1 : 0, p.enabled ? new Date().toISOString() : null, ...own(scope), id, revision).changes) === 1;
export const dropRule = (db: Db, scope: Scope, id: string, revision: number) =>
  Number(run(db, "delete from rules where space=? and space_born=? and owner=? and owner_born=? and id=? and revision=?", ...own(scope), id, revision).changes) === 1;
type Receipt = { id: string; ruleId: string; itemId: string; itemBorn: string; name: string; at: string; from: string; to: string; readAt: string | null };
export const recentReceipts = (db: Db, s: Scope) => all<Receipt>(db,
  'select n.id,r.id "ruleId",r.item "itemId",r.item_born "itemBorn",r.name,n.event_at at,n.from_state "from",n.to_state "to",n.read_at "readAt" from inbox n join rules r on r.id=n.rule_id where r.space=? and r.space_born=? and r.owner=? and r.owner_born=? and n.cleared=0 order by n.id desc limit 100', ...own(s));
export function clearInbox(db: Db, scope: Scope) {
  run(db, "update inbox set cleared=1 where rule_id in (select id from rules where space=? and space_born=? and owner=? and owner_born=?)", ...own(scope));
}
export function acknowledge(db: Db, receiptId: string) {
  // The service has already selected this exact receipt under its owner and project, in the same transaction.
  run(db, "update inbox set read_at=coalesce(read_at,?) where id=?", new Date().toISOString(), receiptId);
}
export function recordStatusNotice(db: Db, s: Scope, item: { id: string; created_at: string; updated_at: string },
  from: ItemState, to: ItemState) {
  if (!isAllowed(db, s)) return;
  const rule = one<{ id: string; statuses: string }>(db,
    "select id,statuses from rules where space=? and space_born=? and owner=? and owner_born=? and item=? and item_born=? and enabled=1 and effective_after<?",
    ...own(s), item.id, item.created_at, item.updated_at);
  if (!rule || !targetStates.safeParse(JSON.parse(rule.statuses)).data?.includes(to)) return;
  run(db, "insert into inbox(id,rule_id,event_at,from_state,to_state) values(?,?,?,?,?) on conflict do nothing",
    newId("prn"), rule.id, item.updated_at, from, to);
  run(db, "delete from inbox where id in (select n.id from inbox n join rules r on r.id=n.rule_id where r.space=? and r.space_born=? and r.owner=? and r.owner_born=? order by n.id desc limit -1 offset 100)", ...own(s));
}
