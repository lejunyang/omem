import { seqEach, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { findUser, listUsers } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import type {} from "../../../context/items/tracking/tiers.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import type { Rule } from "../types.ts";

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 给一件事项开始流程（loops/flows/requests/begin.ts）；事项主人没同意过这份流程的，先问他。 */
    beginFlow: (app: App, itemId: string, flowId: string) => Promise<{ started: boolean; note: string }>;
  }
}

/** omem 自己的这几种事件已经带着事项了，再建会一直触发下去。 */
const HAS_ITEM = ["item.created", "item.status", "flow.stage"];
type Definition = Pick<Rule, "spaceId" | "trigger" | "actions">;

export async function ownerOf(app: App, ref: string) {
  const user = await findUser(app, ref), named = user ? [user] : (await listUsers(app)).filter((u) => u.kind === "person" && u.name.trim() === ref);
  if (named.length !== 1) throw new HttpError(400, named.length ? `有 ${named.length} 个人都叫「${ref}」：写他的 id` : `没有这个成员：${ref}`);
  return named[0].id;
}

/** 存规则时就核对：没有事项可用、流程不存在、归的人进不去，都不留到触发时才失败。 */
export async function checkItemActions(app: App, r: Definition) {
  const omem = r.trigger.event === "omem" ? r.trigger.omemTypes ?? [] : [];
  await seqEach(r.actions, async (a, i) => {
    if (a.type === "create-item") {
      if (omem.some((t) => HAS_ITEM.includes(t))) throw new HttpError(400, "事项和流程的事件已经有事项了，不能再建一件：直接用“开始流程”");
      const owner = a.owner && await ownerOf(app, a.owner);
      if (owner && r.spaceId && !await can(app, owner, "space.read", r.spaceId)) throw new HttpError(400, `${a.owner} 进不去这条规则的空间，事项不能归他`);
    }
    if (a.type !== "start-flow") return;
    if (!await seqSome(extensions("tierFlowExists"), async (has) => await has(app, a.flow, r.spaceId ?? ""))) throw new HttpError(400, `没有流程 ${a.flow}；归某个空间的流程，规则也要归那个空间`);
    const given = r.trigger.event === "object" || omem.length && omem.every((t) => HAS_ITEM.includes(t));
    if (!given && !r.actions.slice(0, i).some((x) => x.type === "create-item")) throw new HttpError(400, "“开始流程”要有事项：前面先加“建一件事项”，或者用对象、事项的变化来触发");
  });
}
