import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/runs/read.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { conversationOfRun } from "../../../kernel/asks/asks.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/** Group turns stay in the named space. A private turn may explicitly target a team it can write. */
export async function origin(app: App, runId?: string | null) {
  if (!runId || !moduleEnabled("tracking") || !moduleEnabled("flows")) return null;
  const run = await one<{ space_id: string | null }>(app.db, "select space_id from runs where id=? and kind='ask'", runId);
  if (!run) return null;
  const conversationId = await conversationOfRun(app, runId);
  const thread = conversationId ? await findThread(app, conversationId) : null;
  if (!thread || !conversationId || thread.settings.group && thread.spaceId !== run.space_id) return null;
  return { conversationId, spaceId: run.space_id, group: !!thread.settings.group };
}

/** One specific message in the current turn, including steering. A different message invalidates the preview. */
export async function requestMessage(app: App, runId: string, user: string, history = false) {
  const turn = await origin(app, runId);
  if (!turn || await runUser(app, runId) !== user) return;
  const r = await getRun(app, runId);
  if (!(history ? ["done", "failed", "cancelled"] : ["queued", "running"]).includes(r.status) || r.input.coordinate || r.input.handoff || r.input.userId && r.input.userId !== user) return;
  const ids = [r.input.messageIds, r.output.steered].flatMap(a => Array.isArray(a) ? a : []);
  const id = ids.at(-1);
  if (typeof id !== "string") return;
  const m = await one<{ text: string; meta: string; user_id: string }>(app.db,
    "select m.text,m.meta,c.user_id from messages m join conversations c on c.id=m.conversation_id where m.id=? and m.role='user' and m.conversation_id=?",
    id, turn.conversationId);
  if (!m?.text) return;
  const meta = json<Record<string, unknown> | null>(m.meta, null);
  if (!meta || (meta.userId ?? m.user_id) !== user || m.user_id !== user && !turn.group ||
    ["speaker", "asker", "wake", "command", "agentReport", "codeResult", "itemStepApproval", "fromAsk", "submission"].some(k => meta[k] != null)) return;
  return { ...turn, ref: `msg:${id}`, text: m.text, stamp: sha256(JSON.stringify([user, turn, id, m.text, meta])) };
}
