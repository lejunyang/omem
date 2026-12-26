import { seqReplace } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { markReadIds } from "../../../kernel/asks/notify.ts";
import { webBase } from "../../../core/util.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { itemFlow } from "../store.ts";

/**
 * What a stage's own run tells the owner with `notify` (its stage note asked it to say a word when
 * done). A stage that is done is not something for the owner to handle:
 * - no 已处理 / 忽略 buttons (they would close or drop the whole item, mid-flow);
 * - it waits for the next digest (`later`), unless the run says the owner has to act (`tone: warning`,
 *   `urgent`) or this is the flow's last stage, whose result is the flow's;
 * - it is the next state of the flow's one card: the card the flow already has (or the one the run
 *   names) is edited, and the progress that follows edits it again (loops/flows/store.ts progress).
 */
export async function stageNotice(app: App, r: Run, a: { entityId?: string; urgency?: "normal" | "urgent" | "later"; tone?: "warning" | "done"; replaces?: string; link?: string; userId: string }) {
  if (r.kind !== "flow-stage") return null;
  const items = Array.isArray(r.input.items) ? (r.input.items as { itemId: string; flowStartedAt?: string }[]) : typeof r.input.itemId === "string" ? [{ itemId: r.input.itemId, flowStartedAt: r.input.flowStartedAt as string | undefined }] : [];
  const mine = a.entityId ? items.find((x) => x.itemId === a.entityId) : items.length === 1 ? items[0] : undefined;
  const flow = mine ? await itemFlow(app, mine.itemId) : null;
  const f = flow && !flow.endedAt && flow.startedAt === mine!.flowStartedAt ? flow : null;
  const stageId = String(r.input.stageId ?? "");
  const asksOwner = a.tone === "warning" || a.urgency === "urgent";
  const last = !!f && f.definition.stages.at(-1)?.id === stageId;
  // Only a card that reached the owner can be edited in place; one still waiting for the digest is taken over (keepFlowCard).
  const card = !a.replaces && f?.card && await one(app.db, "select 1 from notifications where id=? and user_id=? and json_extract(context,'$.larkMessageId') is not null", f.card, a.userId) ? f.card : undefined;
  return {
    itemId: f ? mine!.itemId : null,
    plain: true as const,
    urgency: asksOwner || last ? a.urgency : "later" as const,
    replaces: a.replaces ?? card,
    link: a.link ?? (mine ? `#/items/${mine.itemId}/flow?stage=${encodeURIComponent(stageId)}` : undefined),
  };
}

/**
 * The flow's card is now this notification: what the flow says next edits it. A card of the flow that
 * was still waiting for the digest gives its place there to this one, so a flow is one line in it.
 */
export async function keepFlowCard(app: App, itemId: string, notificationId: string) {
  const before = (await one<{ card: string | null }>(app.db, "select card from item_flows where item_id=? and ended_at is null", itemId))?.card;
  if (before && before !== notificationId && await one(app.db, "select 1 from notifications where id=? and json_extract(context,'$.held')=1 and read_at is null", before)) await markReadIds(app, [before]);
  await run(app.db, "update item_flows set card=? where item_id=? and ended_at is null", notificationId, itemId);
}

const BARE_ID = /(\]\([^)\s]*\)|https?:\/\/[^\s)）]+)|\s*[（(]?`?(?<![0-9A-Za-z_])((?:ask|r|n|i)0m[0-9a-z]{10,})(?![0-9A-Za-z_])`?[）)]?/g;

/**
 * Internal ids mean nothing to the owner. In text an agent wrote for them, a bare run id becomes a
 * link to that run when there is an address to open it at; other bare ids (items, questions,
 * notifications) and a run id nobody can open are dropped, with a label left dangling by that
 * ("评审运行：") dropped too. Ids inside a link or a URL are part of its address and stay.
 */
export async function withoutBareIds(app: App, text: string) {
  const base = webBase(app);
  const out = await seqReplace(text, BARE_ID, async (all, kept: string | undefined, id: string, at: number) => {
    if (kept) return kept;
    if (!id.startsWith("r0m") || !base || !await one(app.db, "select 1 from runs where id=?", id)) return "";
    // A space before the link only where the id had one and the text before it is a word, not punctuation.
    const before = text[at - 1] ?? "";
    return `${/^\s/.test(all) && before && !/[：:，,。；;（(\s]/.test(before) ? " " : ""}[运行记录](${base}/#/runs/${id})`;
  });
  if (out === text) return text;
  return out.split("\n").map((line) => line.replace(/(^|[。；;，,]\s*)[^。；;，,：:\n]{1,12}(?:是|为|：|:)\s*(?=[。；;]?\s*$)/, "$1").replace(/[ \t]+$/, "")).filter((line, i, all) => line.trim() || all[i - 1]?.trim()).join("\n").trim();
}
