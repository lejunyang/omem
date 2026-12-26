import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import { channelMaterialsOf } from "../../../kernel/channels/material-points.ts";
import { correct, decisionOn, noteChecks, openIn, type Check, type Waiting } from "../../../kernel/identity/capture/checks.ts";
import { forget } from "../../../kernel/identity/capture/judge.ts";
import { labelsOf, UNJUDGED } from "../../../kernel/identity/capture/labels.ts";
import { captureRules, meansFit, sentenceOf, type CaptureRule } from "../../../kernel/identity/capture/rules.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { changeRange } from "../../shared/range.ts";
import { getSource } from "../store.ts";

/**
 * What was kept, or held back, before a model had judged it by its person's own sentences (docs/v2/context/capture-privacy.md
 * 3.4): judged now, taken out again where they would not have had it, and let go where it was only waiting. When that
 * happens: redo.ts, once a model answers again; or the person says it themselves (their channel's page).
 */

/** The way anything is deleted (context/erasure/), at once and for good: they had said not to keep it. The rule goes on deciding, so nothing is put on “别再收”. */
export async function eraseJudged(app: App, userId: string, source: string, why: string, messages?: string[]) {
  const { confirm } = await import("../../erasure/service.ts");
  await confirm(app, userId, { scope: messages ? { kind: "messages", source, messages } : { kind: "sources", sources: [{ id: source }] }, reason: `${why}，补判以后删掉`, now: true, byRule: true });
}

const pending = (c: Check) => !!c.rule && ["held", "later", "out", "doubt"].includes(c.result);
export const byRule = (r: Waiting) => r.checks.some(pending);
/** Their copy of a chat: its months, the current one first. */
const copies = async (app: App, userId: string, channel: string, chat: string) => (await all<{ id: string }>(app.db,
  "select id from sources where space_id = ? and kind = 'chat' and deleted_at is null and (uri = ? or uri like ?) order by uri", personalSpaceId(userId), `${channel}:${chat}`, `${channel}:${chat}@%`)).map((s) => s.id);
/** Nothing of it waits any more: it goes where they had it go, from its next message on. */
export async function release(app: App, userId: string, channel: string, chat: string) {
  await withinTx(app.db, async () => {
    if (await openIn(app, userId, channel, chat)) return;
    for (const id of await copies(app, userId, channel, chat)) {
      const { captureScope: _, scopeBy, labels: __, ...meta } = (await getSource(app, id)).meta;
      if (scopeBy !== "unjudged") continue;
      const labels = labelsOf((await getSource(app, id)).meta).filter((l) => l !== UNJUDGED);
      await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify({ ...meta, ...(labels.length ? { labels } : {}) }), id);
    }
  });
}

/**
 * All of one chat, or one document, event or meeting record. Gives how much of what was held back can no longer be read.
 * It stays on record as waiting until there is an answer: when this throws, or is cut short, it is taken up again.
 */
export async function judgeWaiting(app: App, rows: Waiting[]): Promise<number> {
  const [r] = rows, userId = r.userId!, channel = channelMaterialsOf(`${r.channel}:`)!, was = r.checks.find(pending)!;
  const kept = r.result === "later" || r.result === "doubt", ids = r.kind === "chat" ? rows.map((x) => x.messageId) : [];
  let lost = 0;
  if (kept && r.kind === "chat") {
    const { out } = await channel.judgeAgain(app, { userId, chat: r.target, messages: ids }), [copy] = await copies(app, userId, r.channel, r.target);
    if (out.length && copy) await eraseJudged(app, userId, copy, `规则“${was.label}”`, out);
  } else {
    const { gone } = await channel.reread(app, { userId, spaceId: was.space ?? personalSpaceId(userId), kind: r.kind, target: r.target, messages: ids, unheard: !kept, asThem: true });
    // Here, but not to be read again on its platform: for them to say.
    if (kept && gone.length) for (const x of rows) await noteChecks(app, x, x.checks.filter(pending).map((c) => ({ ...c, result: "doubt", sure: c.sure ?? 0 })));
    else lost = gone.length;
  }
  // Answered: what nobody wrote again since is no longer waited for.
  for (const x of rows) if ((await decisionOn(app, x))?.at === x.at) await correct(app, x, (c) => (pending(c) ? null : c));
  if (r.kind === "chat") await release(app, userId, r.channel, r.target);
  return lost;
}

// ---- “判错了” ------------------------------------------------------------------------

const NOT_KEPT: Check["result"][] = ["skip", "held", "out"], OPEN: Check["result"][] = ["held", "out", "later", "doubt"];

/** Their own word on one a model judged. `applies`: whether the rule is for it; `wrong`: the model had said otherwise. `gone`: it was not kept, and cannot be read any more. */
export async function sayApplies(app: App, userId: string, what: { channel: string; kind: string; target: string; messageId: string; rule: string }, applies: boolean): Promise<{ gone: boolean; wrong: boolean }> {
  const about = { userId, channel: what.channel, kind: what.kind, target: what.target, messageId: what.messageId };
  const row = await decisionOn(app, about), c = row?.checks.find((x) => x.rule === what.rule), rule = (await captureRules(app, userId)).find((r) => r.id === what.rule);
  if (!row || !c) throw new HttpError(404, "没有这条记录，或它已经过了 90 天");
  if (!rule || !sentenceOf(rule.conditions)) throw new HttpError(409, "那条规则已经改掉或删掉了，按现在的规则来就行");
  const open = OPEN.includes(c.result), was = NOT_KEPT.includes(c.result), wrong = !open && !applies;
  const does: Check["result"] = !applies ? "take" : rule.collect === "skip" || rule.collect === "store" ? rule.collect : rule.collect ? "take" : rule.scope!;
  await correct(app, about, (x) => (x.rule === c.rule ? { ...x, result: does, own: applies === meansFit(rule.conditions), ...(wrong ? { wrong: true } : {}) } : x));
  forget(app, userId, what.messageId || what.target);
  await audit(app, userId, "capture.judged", what.messageId ? `${what.channel}:${what.messageId}` : what.target, { rule: rule.id, applies });
  const gone = await putRight(app, userId, { ...what, space: c.space ?? personalSpaceId(userId) }, { was, open, applies, rule, scoped: c.result });
  return { gone, wrong };
}

/** What is here follows: read again and kept, taken out, or let go where it was only waiting. True when it is gone. */
async function putRight(app: App, userId: string, what: { channel: string; kind: string; target: string; messageId: string; space: string }, now: { was: boolean; open: boolean; applies: boolean; rule: CaptureRule; scoped: Check["result"] }): Promise<boolean> {
  const chat = !!what.messageId, home = personalSpaceId(userId);
  const here = await one<{ id: string; visibility: string }>(app.db, "select id, visibility from sources where space_id = ? and uri = ? and deleted_at is null", home, chat ? `${what.channel}:${what.target}` : what.target);
  let lost = false;
  if (now.applies && now.rule.collect === "skip") {
    if (!now.was && here) await eraseJudged(app, userId, here.id, `规则“${now.rule.name}”`, chat ? [what.messageId] : undefined);
  } else if (now.was || (now.open && !chat)) {
    const { gone } = await channelMaterialsOf(`${what.channel}:`)!.reread(app, { userId, spaceId: what.space, kind: chat ? "chat" : what.kind, target: what.target, messages: chat ? [what.messageId] : [], unheard: false, asThem: true });
    lost = gone.length > 0;
  } else if (!chat && here && !now.applies && ["private", "mine", "shared"].includes(now.scoped)) {
    // Put there by the sentence alone: as if it had said nothing.
    const { captureScope: _, ...meta } = json<Record<string, unknown>>((await one<{ meta: string }>(app.db, "select meta from sources where id = ?", here.id))!.meta, {});
    await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(meta), here.id);
    if (here.visibility === "private") await changeRange(app, userId, "source", here.id, "mine");
  }
  if (chat) await release(app, userId, what.channel, what.target);
  return lost;
}
