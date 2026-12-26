import type { App } from "../../../core/app.ts";
import { truncate } from "../../../core/util.ts";
import { upsertItem } from "../../../context/items/store.ts";
import { captureSpace } from "../../../kernel/identity/capture-space.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { ruleAccount } from "../account.ts";
import { eventSummary } from "../compile.ts";
import type { Rule, RuleAction, RuleEvent } from "../types.ts";
import { ownerOf } from "./check-items.ts";

/**
 * 规则的两种确定性动作（docs/v2/loops/rules.md “建事项、开始流程”）：不起 Agent，也不经模型。事项归规则所在的空间，
 * 没选空间的归触发它的那个空间，和交给 Agent 时一样；流程开在刚建的那件，或者触发里带着的事项上。
 */
const titleOf = (rule: Rule, e: RuleEvent) => truncate((e.message?.text ?? e.doc?.title ?? e.object?.title ?? e.omem?.title ?? e.meeting?.title ?? rule.name).replace(/\s+/g, " ").trim(), 120) || rule.name;

/** `items`：这次触发里已经建好的事项。返回写进触发记录的话。 */
export async function runItemAction(app: App, rule: Rule, a: Extract<RuleAction, { type: "create-item" | "start-flow" }>, e: RuleEvent, items: string[]): Promise<{ ok: boolean; detail: string }> {
  const { userId, spaceId: personal } = await ruleAccount(app, rule);
  if (a.type === "create-item") {
    const spaceId = rule.spaceId ?? (e.chat ? await captureSpace(app, "lark", e.chat.id, userId) : e.doc?.space ?? e.object?.space ?? e.omem?.space ?? personal);
    const item = await upsertItem(app, undefined, { title: a.title || titleOf(rule, e), detail: eventSummary(e, 4000), spaceId, userId: a.owner ? await ownerOf(app, a.owner) : userId, note: `规则「${rule.name}」建的` }, "agent");
    items.push(item.id);
    return { ok: true, detail: `建了事项「${truncate(item.title, 60)}」（${item.id}）` };
  }
  const [begin] = extensions("beginFlow");
  if (!begin) return { ok: false, detail: "流程模块已关闭" };
  const own = items.length ? [items.at(-1)!] : (e.object?.items.filter((i) => !rule.spaceId || i.space === rule.spaceId).map((i) => i.id) ?? (e.omem?.item ? [e.omem.item.id] : []));
  if (!own.length) return { ok: false, detail: "这次触发没有事项，流程没有开始" };
  const done = [];
  for (const id of own) done.push(await begin(app, id, a.flow));
  return { ok: done.some((d) => !d.note.startsWith("没能")), detail: done.map((d) => d.note).join("；") };
}
