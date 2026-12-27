import { maybeSendCredentialOnboarding } from "../agent/credentials/credentials.ts";
import { accountEntry, loggedIn, loginReminderOn } from "../agent/accounts/state.ts";
import { isQuotaMessage } from "../agent/backends/capacity.ts";
import { webBase, webLink } from "../../core/util.ts";
import { receive, type Inbound } from "../agent/session/inbox.ts";
import { getRun, waitForAnswerRun } from "../agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { notify } from "../asks/notify.ts";
import { nameForOthers } from "../../core/users.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { canReadRun } from "../identity/permissions.ts";
import { refExcerpt } from "../../context/items/work/evidence.ts";
import { citationUrl, resolveCitations } from "./citations.ts";
import { turnFailureReason } from "./turn-failure.ts";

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
  if (input.userId) await maybeSendCredentialOnboarding(app, input.userId);
  const r = await receive(app, input);
  if (r.card) await hooks.onCard?.(r.card);
  if (r.reply !== null && r.reply !== "[card]") return r.reply;
  if (r.card && r.reply === "[card]") return null;
  if (r.merged || !r.runId) {
    await hooks.onMerged?.();
    return null;
  }
  // Front bursts queue one reply; only the oldest of their inbound channel calls sends it.
  const started = await getRun(app, r.runId);
  if (started.kind === "front" && (started.input.messageIds as string[])[0] !== r.messageId) {
    await hooks.onMerged?.();
    return null;
  }
  await hooks.onStart?.(r.runId);
  const done = await waitForAnswerRun(app, r.runId, hooks.onStart);
  // A front run that had nothing to say (front-desk.ts) posts nothing.
  if (done.output.movedTo || done.output.channelDelivered || done.kind === "front" && done.status === "done" && done.output.silent) return null;
  // A late front handoff can join a waiting ask that already owns the channel reply.
  if (started.kind === "front" && done.kind === "ask" && ((done.input.messageIds as string[] | undefined)?.[0] ?? done.input.messageId) !== r.messageId) {
    await hooks.onMerged?.();
    return null;
  }
  // The turn that was running when it came took the message (steer.ts) and answers it.
  if (done.status === "cancelled" && done.output.steeredInto) {
    await hooks.onMerged?.();
    return null;
  }
  const answer = done.status === "done" ? String(done.output.answer ?? "") : done.status === "cancelled" ? "已停止"
    : await failureReply(app, done.id, done.error ?? done.status, input, done.output);
  const note = r.started === "renewed" ? "（距上次对话较久，已开始新会话并带上之前的摘要；/resume 可回到原会话）\n\n" : "";
  return note + (await resolveCitations(app, answer, { runId: done.id, chatId: input.chatId }));
}

/**
 * What a failed turn says in the chat. The error is the host's own log (which AI accounts were tried,
 * whose quota ran out): only the owner, in a chat only they read, gets it as it is. Anyone else, or any
 * group, gets a short reply, and the owner gets the reason privately. Only the member who asked
 * gets the login suggestion, even when the run responsible for the answer changed.
 */
export async function failureReply(app: App, runId: string, error: string, input: Inbound, output: Record<string, unknown> = {}) {
  const { userId } = await hostAccount(app);
  const guest = !!(input.asker || input.askerId);
  const owner = input.userId === userId && !guest;
  if (owner && input.isGroup !== true) return `处理失败：${error}`;
  const visible = await canReadRun(app, userId, runId);
  if (visible) await notify(app, { userId, title: "有一轮没处理成", body: error, runId, link: `#/runs/${runId}`, plain: true });
  const login = output.memberLogin;
  if (!owner && !guest && input.isGroup === false && login && typeof login === "object" &&
      "userId" in login && login.userId === input.userId && "backend" in login && typeof login.backend === "string") {
    const entry = accountEntry(app, login.backend);
    if (entry && loginReminderOn(app, entry.id)) {
      if (await loggedIn(app, input.userId, entry.id)) return `你已登录 ${entry.name}。请再发一次刚才的问题。`;
      const page = webBase(app) ? `[我的 AI 账号](${webLink(app, "#/account")})` : "omem 网页的「账号 → 我的 AI 账号」";
      const reason = isQuotaMessage(error) ? "备用 AI 的用量已达上限。" : "这次没有可用的 AI。";
      return `${reason}请在${page}登录自己的 ${entry.name} 账号，再发一次刚才的问题。`;
    }
  }
  const reason = turnFailureReason(error, output);
  if (!visible || guest) return reason ?? "这次没处理成，请稍后再试。";
  const notice = owner ? `详细原因已经私下发给你（运行 ${runId}）。` : `已经告诉${await nameForOthers(app, userId)}了。`;
  return reason ? reason + notice : `这次没处理成，${notice}请稍后再试。`;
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
    // Each part is encoded separately. Keep both UTF-16 code units of a character in the same part.
    if (cut > 1 && rest.codePointAt(cut - 1)! > 0xffff) cut--;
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
export async function notificationOrigins(app: App, refs: string[], userId: string) {
  const groups = new Map<string, { url: string | null; title: string; excerpts: string[] }>();
  for (const ref of refs) {
    if (!/^(src|mem|msg):/.test(ref)) continue;
    const ex = await refExcerpt(app, ref, undefined, userId);
    if (!ex) continue;
    const url = /^(src|msg):/.test(ref) ? await citationUrl(app, ref) : null;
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
