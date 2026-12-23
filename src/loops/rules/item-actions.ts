import type { App } from "../../core/app.ts";
import { findUser, listUsers } from "../../core/users.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { upsertItem } from "../../context/items/store.ts";
import { captureSpace } from "../../kernel/identity/capture-space.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import type {} from "../../context/items/tracking/tiers.ts";
import { ruleAccount } from "./account.ts";
import { eventSummary } from "./compile.ts";
import type { Rule, RuleAction, RuleEvent } from "./types.ts";

/**
 * 规则的两种确定性动作（docs/v2/loops/rules.md “建事项、开始流程”）：不起 Agent，也不经模型。事项归规则所在的空间，
 * 没选空间的归触发它的那个空间，和交给 Agent 时一样；流程开在刚建的那件，或者触发里带着的事项上。
 */
declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 给一件事项开始流程（loops/flows/requests/begin.ts）。`agreed` 里没有事项主人的，先问他一次。 */
    beginFlow: (app: App, itemId: string, flowId: string, agreed: string[]) => Promise<{ started: boolean; note: string }>;
  }
}

/** omem 自己的这几种事件已经带着事项了，再建会一直触发下去。 */
const HAS_ITEM = ["item.created", "item.status", "flow.stage"];
type Definition = Pick<Rule, "spaceId" | "trigger" | "actions">;
export const itemAction = (a: { type: string }) => a.type === "create-item" || a.type === "start-flow";

function ownerOf(app: App, ref: string) {
  const user = findUser(app, ref), named = user ? [user] : listUsers(app).filter((u) => u.kind === "person" && u.name.trim() === ref);
  if (named.length !== 1) throw new HttpError(400, named.length ? `有 ${named.length} 个人都叫「${ref}」：写他的 id` : `没有这个成员：${ref}`);
  return named[0].id;
}

/** 存规则时就核对：没有事项可用、流程不存在、归的人进不去，都不留到触发时才失败。 */
export function checkItemActions(app: App, r: Definition) {
  const omem = r.trigger.event === "omem" ? r.trigger.omemTypes ?? [] : [];
  r.actions.forEach((a, i) => {
    if (a.type === "create-item") {
      if (omem.some((t) => HAS_ITEM.includes(t))) throw new HttpError(400, "事项和流程的事件已经有事项了，不能再建一件：直接用“开始流程”");
      const owner = a.owner && ownerOf(app, a.owner);
      if (owner && r.spaceId && !can(app, owner, "space.read", r.spaceId)) throw new HttpError(400, `${a.owner} 进不去这条规则的空间，事项不能归他`);
    }
    if (a.type !== "start-flow") return;
    if (!extensions("tierFlowExists").some((has) => has(app, a.flow, r.spaceId ?? ""))) throw new HttpError(400, `没有流程 ${a.flow}；归某个空间的流程，规则也要归那个空间`);
    const given = r.trigger.event === "object" || omem.length && omem.every((t) => HAS_ITEM.includes(t));
    if (!given && !r.actions.slice(0, i).some((x) => x.type === "create-item")) throw new HttpError(400, "“开始流程”要有事项：前面先加“建一件事项”，或者用对象、事项的变化来触发");
  });
}

const titleOf = (rule: Rule, e: RuleEvent) => truncate((e.message?.text ?? e.doc?.title ?? e.object?.title ?? e.omem?.title ?? e.meeting?.title ?? rule.name).replace(/\s+/g, " ").trim(), 120) || rule.name;

/** `items`：这次触发里已经建好的事项。返回写进触发记录的话。 */
export async function runItemAction(app: App, rule: Rule, a: Extract<RuleAction, { type: "create-item" | "start-flow" }>, e: RuleEvent, items: string[]): Promise<{ ok: boolean; detail: string }> {
  const { userId, spaceId: personal } = ruleAccount(app, rule);
  if (a.type === "create-item") {
    const spaceId = rule.spaceId ?? (e.chat ? captureSpace(app, "lark", e.chat.id, userId) : e.doc?.space ?? e.object?.space ?? e.omem?.space ?? personal);
    const item = upsertItem(app, undefined, { title: a.title || titleOf(rule, e), detail: eventSummary(e, 4000), spaceId, userId: a.owner ? ownerOf(app, a.owner) : userId, note: `规则「${rule.name}」建的` }, "agent");
    items.push(item.id);
    return { ok: true, detail: `建了事项「${truncate(item.title, 60)}」（${item.id}）` };
  }
  const [begin] = extensions("beginFlow");
  if (!begin) return { ok: false, detail: "流程模块已关闭" };
  const own = items.length ? [items.at(-1)!] : (e.object?.items.filter((i) => !rule.spaceId || i.space === rule.spaceId).map((i) => i.id) ?? (e.omem?.item ? [e.omem.item.id] : []));
  if (!own.length) return { ok: false, detail: "这次触发没有事项，流程没有开始" };
  const done = [];
  for (const id of own) done.push(await begin(app, id, a.flow, [userId]));
  return { ok: done.some((d) => !d.note.startsWith("没能")), detail: done.map((d) => d.note).join("；") };
}
