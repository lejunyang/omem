import type { App } from "../../../core/app.ts";
import { dbBackend, inTx, tx } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { onItemStatus, type StatusHook } from "../../../context/items/store.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { liveProject, lockedOwnedItem, projectPrincipal } from "./live-access.ts";
import type { DraftSession } from "./project-access.ts";
import {
  acknowledge, clearInbox, dropRule, hasPersonalRuleStore, insertRule, isAllowed, itemState, ownRule, recentReceipts,
  recordStatusNotice, rulesFor, setAllowed, updateRule, viewRule, withPersonalRules,
} from "./live-store.ts";

type Preferences = Parameters<typeof insertRule>[3];
export type Operation =
  | { op: "policy"; allowed?: boolean }
  | { op: "list" | "inbox" | "clear" }
  | { op: "create"; itemId: string; preferences: Preferences }
  | { op: "update"; id: string; revision: number; preferences: Preferences & { enabled: boolean } }
  | { op: "delete"; id: string; revision: number }
  | { op: "ack"; id: string };

const mode = (app: App) => dbBackend(app.db) === "postgres" ? "deferred" as const : "immediate" as const;
const denied = () => new HttpError(403, "该项目尚未允许个人规则，或你没有当前权限");
const notFound = () => new HttpError(404, "事项、个人规则或提醒不存在");
const stale = () => new HttpError(409, "个人规则已变更，请重新读取后再试");

/** Main account and project/space permission checks hold until the local operation has completed.
 * There is no member identity fallback and no client-selected userId or action kind. */
export function usePersonalRule(app: App, auth: DraftSession | null, spaceId: string, input: Operation) {
  if (!moduleEnabled("rules")) throw new HttpError(404, "规则模块已关闭");
  if (!auth || auth.via !== "session" || auth.restricted !== false) throw new HttpError(403, "请使用本人登录会话");
  return tx(app.db, () => {
    const actor = projectPrincipal(app, auth.userId, auth);
    const project = actor && liveProject(app, actor.userId, spaceId, input.op === "policy");
    if (!actor || !project) throw denied();
    const scope = { ...actor, ...project };
    if (input.op === "policy") return withPersonalRules(app, input.allowed === true, db =>
      input.allowed === undefined ? { allowed: isAllowed(db, project) } : setAllowed(db, project, input.allowed)) ?? { allowed: false };
    const value = withPersonalRules(app, false, db => {
      if (!isAllowed(db, project)) throw denied();
      const readable = (id: string, born: string) => lockedOwnedItem(app, scope, id)?.created_at === born;
      if (input.op === "list") return { rules: rulesFor(db, scope).filter(r => readable(r.item, r.item_born)).map(viewRule) };
      if (input.op === "clear") { clearInbox(db, scope); return { ok: true }; }
      if (input.op === "inbox") return { notices: recentReceipts(db, scope).filter(r => readable(r.itemId, r.itemBorn))
        .map(({ itemBorn: _, ...notice }) => notice) };
      if (input.op === "ack") {
        const notice = recentReceipts(db, scope).find(r => r.id === input.id);
        if (!notice || !readable(notice.itemId, notice.itemBorn)) throw notFound();
        acknowledge(db, notice.id);
        return { ok: true };
      }
      if (input.op === "create") {
        const item = lockedOwnedItem(app, scope, input.itemId);
        if (!item) throw notFound();
        const rule = insertRule(db, scope, item, input.preferences);
        if (!rule) throw new HttpError(409, "该事项已有个人规则，或该项目已达到 50 条个人规则");
        return { rule };
      }
      if (!("id" in input)) throw notFound();
      const rule = ownRule(db, scope, input.id);
      if (!rule) throw notFound();
      if (input.op === "delete") {
        if (!dropRule(db, scope, rule.id, input.revision)) throw stale();
        return { ok: true };
      }
      if (!readable(rule.item, rule.item_born)) throw notFound();
      if (!updateRule(db, scope, rule.id, input.revision, input.preferences)) throw stale();
      return { rule: viewRule(ownRule(db, scope, rule.id)!) };
    });
    if (value === undefined) throw denied();
    return value;
  }, { mode: mode(app) });
}

const committedItemStatus: StatusHook = (app, before, after) => {
  // A write nested in someone else's transaction may still roll back. There is no replay or queued work.
  if (!moduleEnabled("rules") || !hasPersonalRuleStore(app) || inTx(app.db) || before.status === after.status
      || before.userId !== after.userId || before.spaceId !== after.spaceId) return;
  const from = itemState.safeParse(before.status), to = itemState.safeParse(after.status);
  if (!from.success || !to.success) return;
  try {
    tx(app.db, () => {
      const actor = projectPrincipal(app, after.userId);
      const project = actor && liveProject(app, actor.userId, after.spaceId);
      if (!actor || !project) return;
      const scope = { ...actor, ...project };
      withPersonalRules(app, false, db => {
        if (!isAllowed(db, project)) return;
        const item = lockedOwnedItem(app, scope, after.id);
        if (!item || item.created_at !== after.createdAt || item.updated_at !== after.updatedAt || item.status !== to.data) return;
        recordStatusNotice(db, scope, item, from.data, to.data);
      });
    }, { mode: mode(app) });
  } catch {
    // Never let a local inbox error change the source item's result, or log private item/rule data.
    console.warn("[omem] 个人规则收件箱暂不可写，已跳过此次状态提醒");
  }
};

export const registerPersonalItemRules = () => onItemStatus(committedItemStatus);
