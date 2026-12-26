import type { App } from "../../core/app.ts";
import type { Who } from "../sources/run-context.ts";

/**
 * One role looks after an item in the background (src/loops/flows/roles/item-follow.md): what changed when its places
 * have news (runs of kind `item-follow`, loops/flows/follow/index.ts), whether it is done, and a look before it
 * expires (`item-settle`, agents/jobs.ts; also 从这件事学习, situations/teaching.ts). The run's kind
 * picks the role's sections (`<!-- when: item-follow -->` / `item-settle`) and, here, its tools: each
 * kind hands in with its own tool and does not see the other's.
 */
export const ITEM_ROLE = "item-follow" as const;

export type ItemRoleTools = { denyTools: string[]; addTools?: string[]; requiredTools?: string[] };

export function itemRoleTools(kind: string, input: { situationTeaching?: unknown; checks?: unknown } = {}): ItemRoleTools {
  if (kind === "item-follow") return { denyTools: ["settle_items", "list_items"] };
  // 从这件事学习: a proposal from a finished item, nothing to settle.
  if (typeof input.situationTeaching === "string") return { denyTools: ["note_item_change", "req_read", "settle_items"], addTools: ["propose_situation"], requiredTools: ["propose_situation"] };
  // Settling: what a finished item leaves worth keeping is nominated for the Wiki writers (wiki/distill.ts).
  if (Array.isArray(input.checks)) return { denyTools: ["note_item_change", "req_read"], requiredTools: ["settle_items"], addTools: ["nominate_distill"] };
  return { denyTools: ["note_item_change", "req_read"], requiredTools: ["settle_items"] };
}

/**
 * The chats and people the items of an item-role run involve, as on record (sources/run-context.ts),
 * read as the items' person in the run's spaces: the chats they are tied to, the people their findings
 * name and `people` (who wrote this batch's lines), and the lines of work they sit under. "" when nothing
 * is on record.
 */
export async function itemRunContext(app: App, itemIds: string[], userId: string, spaces: string[] | null, people: Who[] = []): Promise<string> {
  const { mergeSubjects, peopleChatsContext, readerFor, subjectsOfItems } = await import("../sources/run-context.ts");
  return peopleChatsContext(app, mergeSubjects({ people }, await subjectsOfItems(app, itemIds)), await readerFor(app, userId, spaces), { workState: true });
}
