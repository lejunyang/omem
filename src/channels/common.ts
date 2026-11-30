import { maybeSendCredentialOnboarding } from "../agents/credentials.ts";
import { receive, type Inbound } from "../agents/inbox.ts";
import { getRun, waitForRun } from "../agents/runs.ts";
import type { App } from "../core/app.ts";
import { notify } from "../core/notify.ts";
import { nameForOthers, OWNER } from "../core/users.ts";
import { refExcerpt } from "../items/evidence.ts";
import { citationUrl, resolveCitations } from "./citations.ts";

/**
 * Shared path for chat channels (Feishu, Telegram, QQ via OneBot…): the
 * owner's message enters the inbox (commands, threads, merging) and the answer
 * comes back as plain Markdown with internal citations made openable or left out
 * (citations.ts: other apps cannot open omem's own references). Returns null when the message was
 * merged into a turn whose answer another call is already waiting for.
 */
export async function answerFromChannel(
  app: App,
  input: Inbound & { channel: string; chatId: string },
  hooks: { onStart?: (runId: string) => void | Promise<void>; onMerged?: () => void | Promise<void>; onCard?: (card: Record<string, unknown>) => void | Promise<void> } = {},
): Promise<string | null> {
  if (input.userId) maybeSendCredentialOnboarding(app, input.userId);
  const r = await receive(app, input);
  if (r.card) await hooks.onCard?.(r.card);
  if (r.reply !== null && r.reply !== "[card]") return r.reply;
  if (r.card && r.reply === "[card]") return null;
  if (r.merged || !r.runId) {
    await hooks.onMerged?.();
    return null;
  }
  await hooks.onStart?.(r.runId);
  let done = await waitForRun(app, r.runId);
  // Switched to another AI mid-turn (switch_run_ai): the turn is done again by a new run; its answer is this one.
  for (let hops = 0; done.status !== "done" && getRun(app, done.id).output.replacedBy && hops < 5; hops++) {
    const next = String(getRun(app, done.id).output.replacedBy);
    r.runId = next;
    await hooks.onStart?.(next);
    done = await waitForRun(app, next);
  }
  // Card answers may merge into this turn. That background turn posts through the thread sender.
  if (getRun(app, r.runId).output.channelDelivered) return null;
  // The turn that was running when it came took the message (steer.ts) and answers it.
  if (done.status === "cancelled" && getRun(app, r.runId).output.steeredInto) {
    await hooks.onMerged?.();
    return null;
  }
  const answer = done.status === "done" ? String((getRun(app, r.runId).output as { answer?: string }).answer ?? "") : done.status === "cancelled" ? "（已停止）"
    : failureReply(app, r.runId, done.error ?? done.status, input);
  const note = r.started === "renewed" ? "（距上次对话较久，已开始新会话并带上之前的摘要；/resume 可回到原会话）\n\n" : "";
  return note + (await resolveCitations(app, answer, { runId: r.runId, chatId: input.chatId }));
}

/**
 * What a failed turn says in the chat. The error is the host's own log (which AI accounts were tried,
 * whose quota ran out): only the owner, in a chat only they read, gets it as it is. Anyone else, or any
 * group, gets one plain line, and the owner gets the reason privately.
 */
export function failureReply(app: App, runId: string, error: string, input: Inbound) {
  const owner = (input.userId ?? OWNER) === OWNER;
  if (owner && input.isGroup !== true) return `处理失败：${error}`;
  notify(app, { title: "有一轮没处理成", body: error, runId, link: `#/runs/${runId}`, plain: true });
  return owner ? `这次没处理成，原因已经私下发给你（运行 ${runId}）。`
    : `这次没处理成，已经告诉${nameForOthers(app, OWNER)}了，稍后可以再 @ 我试一次。`;
}

export { citationUrl, externalUrl, localPathLinks, resolveCardCitations, resolveCitations, resolveCitationsSync } from "./citations.ts";

export function plainCitations(md: string) {
  return md
    .replace(/\[([^\]]*)\]\((?:src|mem|msg|wiki):[^)]+\)/g, "$1")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1");
}

/** Split long replies for channels with message size limits. */
export function chunkMessage(text: string, max: number) {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Where a notification's evidence came from, as lines a reader can judge without opening them:
 * one link per final URL (several refs into the same chat share it), labelled with the source
 * title, followed by short excerpts of the cited lines. Sources without an external URL keep
 * their excerpt as plain text.
 */
export function notificationOrigins(app: App, refs: string[]) {
  const groups = new Map<string, { url: string | null; title: string; excerpts: string[] }>();
  for (const ref of refs) {
    if (!/^(src|mem|msg):/.test(ref)) continue;
    const ex = refExcerpt(app, ref);
    if (!ex) continue;
    const url = /^(src|msg):/.test(ref) ? citationUrl(app, ref) : null;
    // Lines of one chat share an entry (opening at the first one cited).
    const key = url?.replace(/&position=\d+$/, "") ?? ref.replace(/#.*$/, "");
    const g = groups.get(key) ?? { url, title: ex.title, excerpts: [] };
    if (ex.text && !g.excerpts.includes(ex.text)) g.excerpts.push(ex.text);
    groups.set(key, g);
  }
  const safe = (t: string) => t.replace(/[[\]]/g, (c) => (c === "[" ? "【" : "】")).replace(/[*_`<>]/g, "");
  return [...groups.values()]
    .slice(0, 5)
    .map((g) => {
      const head = g.url ? `[${safe(g.title)}](${g.url})` : safe(g.title);
      const quotes = g.excerpts.slice(0, 3).map((e) => `「${safe(e)}」`).join(" ");
      return `- ${head}${quotes ? `：${quotes}` : ""}${g.excerpts.length > 3 ? ` 等 ${g.excerpts.length} 处` : ""}`;
    })
    .join("\n");
}
