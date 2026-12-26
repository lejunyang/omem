import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one, run as exec } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { OWNER } from "../../core/users.ts";
import { createAsk, registerAskHandler, setAskResult } from "../../kernel/asks/asks.ts";
import { HttpError, json, localStamp, truncate, webLink } from "../../core/util.ts";
import { isQuotaMessage, outOfQuotaList } from "../../kernel/agent/backends/capacity.ts";
import type { QuotaWait } from "./code-recovery.ts";
import { roundText, workRootOf, workTitle } from "./tasks/code-tasks.ts";
import { isBackendDown, isRetryableAgentError } from "../../kernel/agent/run/runner.ts";
import { runUser, type Run } from "../../kernel/agent/run/runs.ts";
import { isAgentRunError } from "../../kernel/agent/types.ts";
import { modelLabel } from "../../kernel/agent/ai/model-names.ts";

/**
 * A coding round stopped on an error. What the owner is told is why, in a sentence, and what happens
 * next; the backend's own words (often a JSON error) stay on the run's page.
 *
 * Several delegations stopping for the same reason within a short while — the account's quota ran
 * out while seven of them were coding — are one notification that lists them: each later stop
 * updates the one already sent (`replaces`) instead of pinging again.
 *
 * A spent quota need not wait for the owner (agents.autoAdvance.codeOnQuota): the round goes back to
 * the queue until the quota resets (`quotaPlan`), or a weaker model has already taken it over inside
 * the run (runner.ts `quotaSwitch`, `noteCodeSwitched`). Only what needs the owner is pushed: a round
 * that waits is told with the day's list, one that moved on or went on again stays on the web.
 */

export type StopCause = "quota" | "busy" | "down" | "other";

/** How long stops of the same cause keep going into the notification already sent. */
export const STOP_WINDOW_MS = 30 * 60_000;
/** Waits for a quota in a row, the coder getting nothing done in between, before the round stops for the owner. */
export const QUOTA_WAITS = 4;
/** A reset time that is already here, or a few seconds off, is not tried at once. */
const MIN_WAIT_MS = 5 * 60_000;
/** The provider's clock and ours are not the same one. */
const RESET_MARGIN_MS = 60_000;

function causes(error: unknown) {
  const chain: Error[] = [];
  for (let e: unknown = error; e instanceof Error && chain.length < 5; e = e.cause) chain.push(e);
  return chain;
}

/** Why the backends gave up, by the classifications the runner already goes by (runner.ts, capacity.ts), through the error's causes. */
export function stopCause(error: unknown): StopCause {
  const chain = causes(error);
  const any = (test: (e: Error) => boolean) => chain.some((e) => test(e));
  // A backend left for a spent quota, whatever the last one tried after it failed on (the runner says so).
  if (any((e) => !!(e as { quotaBackAt?: string }).quotaBackAt || (isAgentRunError(e) ? e.kind === "quota" : isQuotaMessage(e.message)))) return "quota";
  if (any((e) => isRetryableAgentError(e))) return "busy";
  if (any((e) => isBackendDown(e))) return "down";
  return "other";
}

/** The owner's accounts marked spent right now (a queue that gave up is marked the same way, and is not this). */
const spentNow = async (app: App) => (await outOfQuotaList(app)).filter((e) => (e as { reason?: string }).reason !== "queue");

export type QuotaPlan = { wait: QuotaWait } | { gaveUp: number };

/**
 * What a round stopped on a spent quota does next, by the owner's setting: null leaves it stopped for
 * the owner (`stop`, or not a quota); `wait` is when it tries again — when the first backend it may use
 * is due back, by what the runner saw, else the host's records, else in an hour; `gaveUp` after
 * QUOTA_WAITS waits in a row that each ended on a spent quota again.
 */
export async function quotaPlan(app: App, run: Run, error: unknown, at = Date.now()): Promise<QuotaPlan | null> {
  if (app.config.agents.autoAdvance.codeOnQuota === "stop" || stopCause(error) !== "quota") return null;
  const before = run.output.quotaWait as QuotaWait | undefined;
  if (before && before.tries >= QUOTA_WAITS) return { gaveUp: before.tries };
  const said = causes(error).map((e) => (e as { quotaBackAt?: string }).quotaBackAt).find(Boolean);
  const back = Date.parse(said ?? (await spentNow(app)).map((e) => e.until).sort()[0] ?? "") || at + 3_600_000;
  return { wait: { since: before?.since ?? new Date(at).toISOString(), tries: (before?.tries ?? 0) + 1, until: new Date(Math.max(back + RESET_MARGIN_MS, at + MIN_WAIT_MS)).toISOString() } };
}

type Stopped = { rootId: string; runId: string; title: string; round: string; until?: string; to?: string; resumed?: boolean };
type Group = { id: string; at: string; works: Stopped[] };
type Kind = "quota" | "busy" | "down" | "quota:wait" | "quota:switched" | "busy:switched";

const stamp = (app: App, iso: string) => localStamp(iso, app.config.timezone, { short: true });
const groupKey = (userId: string, kind: Kind) => `code-stop:${userId}:${kind}`;
const groupOf = async (app: App, key: string) => json<Group | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? "null", null);
const saveGroup = (app: App, key: string, group: Group) => exec(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", key, JSON.stringify(group));

/** `noTier`: said of a round a weaker model took over, where only the coder's own tier had nothing left. */
async function why(app: App, cause: Exclude<StopCause, "other">, noTier = false): Promise<string> {
  if (cause === "busy") return app.config.agents.autoAdvance.codeOnQuota === "switch" ? "AI 后端排队太久没排上，别的可用模型也都没接上。" : "AI 后端排队太久没排上，也没有别的不低于原档位的后端可换（按设置不换更弱的模型）。";
  if (cause === "down") return "AI 后端中途断了，重试和换后端都没接上。";
  const names = await seqMap(await spentNow(app), async (e) => `${"model" in e && e.model ? `${e.account} 的 ${await modelLabel(e.model)}` : e.source}（${stamp(app, e.until)} 恢复）`);
  return `${names.length ? names.join("、") : "AI 后端"}的额度用完了，${!noTier && app.config.agents.autoAdvance.codeOnQuota === "switch" ? "也没有别的可用的模型可换" : "没有别的不低于原档位的后端可换"}。`;
}

const TITLE: Record<Exclude<StopCause, "other">, string> = { quota: "AI 额度用完", busy: "AI 后端排不上", down: "AI 后端断了" };
const RETRY = "在交办页点“重试”，或跟助手说继续，会接着上次的进度做。";

/**
 * One notification for the delegations of one kind of stop within STOP_WINDOW_MS: the one already sent
 * is replaced by the list with this one in it. `render` words it from the list.
 */
async function tell(app: App, userId: string, kind: Kind, me: Stopped, render: (works: Stopped[]) => { title: string; body: string } | Promise<{ title: string; body: string }>, opts: { urgency?: "later" | "silent"; tone?: "warning" }) {
  const key = groupKey(userId, kind);
  const before = await groupOf(app, key);
  const fresh = before && Date.now() - Date.parse(before.at) < STOP_WINDOW_MS ? before : null;
  const works = [...(fresh?.works ?? []).filter((w) => w.rootId !== me.rootId), me];
  const { title, body } = await render(works);
  const send = (replaces?: string) => notify(app, { userId, runId: me.runId, title, body, link: works.length > 1 ? "#/code" : `#/runs/${me.runId}`, ...opts, ...(replaces ? { replaces } : {}) });
  let sent;
  try {
    sent = await send(fresh?.id);
  } catch {
    // The earlier one is gone (cleared, another user's): this one stands on its own.
    sent = await send();
  }
  await saveGroup(app, key, { id: sent.id, at: sent.at, works });
}

const listed = (app: App, works: Stopped[], mark: (w: Stopped) => string) =>
  works.map((w) => `- [${w.title}](${webLink(app, `#/code/${w.runId}`)})${mark(w) ? `（${mark(w)}）` : ""}`).join("\n");

/** What the notification of rounds waiting for a quota says, also once some of them went on again (noteCodeResumed). */
async function waitingText(app: App, works: Stopped[]) {
  const left = works.filter((w) => !w.resumed);
  const one = works.length === 1 ? works[0] : null;
  if (!left.length) return {
    title: one ? `交办接着做了：${one.title}` : `${works.length} 个交办都接着做了`,
    body: one ? `之前等 AI 额度恢复的${one.round || "这次交办"}，接着上次的进度在做了，做完照常评审、通知你。` : `之前等 AI 额度恢复的这几个交办，都接着上次的进度在做了，做完照常评审、通知你：\n${listed(app, works, (w) => w.round)}`,
  };
  const untils = [...new Set(left.map((w) => w.until!))].sort();
  const when = untils.length === 1 ? `${stamp(app, untils[0])} 额度恢复后` : "额度恢复后";
  return {
    title: one ? `AI 额度用完，等恢复后接着做：${one.title}` : `AI 额度用完，${works.length} 个交办等恢复后接着做`,
    body: [
      await why(app, "quota"),
      one ? `${one.round || "这次交办"}停在编码中途，已提交的改动都留着。` : `这 ${works.length} 个交办停在编码中途，已提交的改动都留着：\n${listed(app, works, (w) => [w.round, w.resumed ? "已接着做" : untils.length > 1 ? `${stamp(app, w.until!)} 再试` : ""].filter(Boolean).join("，"))}`,
      `${when}自己接着上次的进度做，不用管。想早点接着做：账号补了额度或想换一个 AI 时，跟助手说继续，或在交办页点“接着做”。`,
    ].join("\n\n"),
  };
}

/** Tell the owner a coding round stopped (not on their own word): merged with the stops of the same cause just before. `plan`: what quotaPlan decided for it. */
export async function notifyCodeStop(app: App, run: Run, error: Error, userId: string, plan?: QuotaPlan | null) {
  const cause = stopCause(error);
  const me: Stopped = { rootId: await workRootOf(app, run.id), runId: run.id, title: await workTitle(app, run.id) || run.title, round: roundText(run) };
  if (cause === "other") {
    // Its own words, once: there is no telling what it shares with another delegation's error.
    const said = truncate(error.message.split("\n")[0].trim(), 200);
    const body = `${me.round ? `${me.round}，` : ""}编码 Agent 出错停下了：${said}\n\n已提交的改动都留着。点“重试”在原来的工作区接着做；完整的报错在运行页。`;
    // The card carries the retry itself (the same as the run page's button), and the run page as a link.
    const ask = await createAsk(app, { runId: run.id, conversationId: null, userId, allowText: false, question: body,
      options: [{ label: "重试" }, { label: "先不管", style: "default" }],
      ui: { links: [{ text: "看运行记录", url: webLink(app, `#/runs/${run.id}`) }] },
      context: { handler: RETRY_HANDLER, notificationOnly: true, codeRunId: run.id } });
    await notify(app, { userId, runId: run.id, askId: ask.id, title: `编码停下：${me.title}`, body, link: `#/runs/${run.id}` });
    return;
  }
  // It goes on by itself when the quota is back: nothing for the owner to do now, so it comes with the day's list.
  if (plan && "wait" in plan) return tell(app, userId, "quota:wait", { ...me, until: plan.wait.until }, (works) => waitingText(app, works), { urgency: "later" });
  const goOn = cause !== "quota" ? `过一会儿${RETRY}`
    : plan && "gaveUp" in plan ? `已经连着等了 ${plan.gaveUp} 次额度恢复都没接上，不再自己试了，停着等你：额度确实回来后${RETRY}`
    : `停着等你，额度恢复后不会自己接着跑：到时${RETRY}`;
  await tell(app, userId, cause, me, async (works) => ({
    title: works.length > 1 ? `${TITLE[cause]}，${works.length} 个交办停下` : `${TITLE[cause]}，交办停下：${me.title}`,
    body: [
      await why(app, cause),
      works.length > 1 ? `这 ${works.length} 个交办停在编码中途，已提交的改动都留着：\n${listed(app, works, (w) => w.round)}` : `${me.round ? `${me.round}` : "这次交办"}停在编码中途，已提交的改动都留着。`,
      goOn,
    ].join("\n\n"),
  }), { tone: "warning" });
}

/**
 * A round that waited for a quota is coding again: the notification that said it waits now says so,
 * without a ping (the card it went out as is edited; one still held for the day's list never goes out).
 */
export async function noteCodeResumed(app: App, run: Run, userId: string) {
  const key = groupKey(userId, "quota:wait");
  const group = await groupOf(app, key);
  const rootId = await workRootOf(app, run.id);
  if (!group || !group.works.some((w) => w.rootId === rootId && !w.resumed)) return;
  const works = group.works.map((w) => (w.rootId === rootId ? { ...w, resumed: true } : w));
  try {
    const sent = await notify(app, { userId, runId: run.id, ...await waitingText(app, works), link: works.length > 1 ? "#/code" : `#/runs/${run.id}`, urgency: "silent", replaces: group.id });
    await saveGroup(app, key, { id: sent.id, at: group.at, works });
  } catch {
    // The notification is gone: nothing to bring up to date.
  }
}

/**
 * A spent quota or a full queue left no backend of the coder's tier and a weaker model took the round over
 * inside the run (the owner's setting `switch`): a trace on the web, since the owner did not pick that model.
 */
export async function noteCodeSwitched(app: App, run: Run, userId: string, to: string, cause: "quota" | "busy" = "quota") {
  const me: Stopped = { rootId: await workRootOf(app, run.id), runId: run.id, title: await workTitle(app, run.id) || run.title, round: roundText(run), to };
  const head = cause === "busy" ? "AI 后端排不上" : "AI 额度用完";
  await tell(app, userId, cause === "busy" ? "busy:switched" : "quota:switched", me, async (works) => ({
    title: works.length > 1 ? `${head}，${works.length} 个交办换了模型接着做` : `${head}，已换成 ${to} 接着做：${me.title}`,
    body: [
      cause === "busy" ? "原来的 AI 后端排队太久，同档位的后端也没排上。" : await why(app, "quota", true),
      works.length > 1 ? `按设置换了别的模型接着这一轮做，进度都留着：\n${listed(app, works, (w) => [w.round, `换成 ${w.to}`].filter(Boolean).join("，"))}` : `按设置换成 ${to} 接着${me.round || "这一轮"}做，进度都留着。`,
      "换上的模型可能比原来的弱，评审照常把关。不想自动换，在 设置 → 助手 → 推进工作 里把“编码时 AI 额度用完或排不上”改成“等额度恢复”。",
    ].join("\n\n"),
  }), { urgency: "silent" });
}

/** The 重试 on a stopped round's card: the run page's retry (retry.ts), by the run's own person or the owner. */
const RETRY_HANDLER = "code-stop-retry";
registerAskHandler(RETRY_HANDLER, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  try {
    const next = await (await import("../../kernel/agent/run/retry.ts")).retryRun(app, String(ctx.codeRunId), ask.userId);
    await setAskResult(app, ask.id, `已接着做：[新的一轮](${webLink(app, `#/runs/${next.id}`)})`);
  } catch (e) {
    await setAskResult(app, ask.id, `没能重试：${(e as Error).message}`);
  }
}, async (app, ask, ctx, by, answer) => {
  if (by !== ask.userId && by !== OWNER) throw new HttpError(403, "只有交办的人能重试");
  if (answer.choice !== 0) return;
  const id = String(ctx.codeRunId);
  const r = await one<{ status: string }>(app.db, "select status from runs where id = ? and kind = 'code'", id);
  if (!r) throw new HttpError(404, "这一轮已经不在了");
  if (id !== ask.runId || await runUser(app, id) !== ask.userId) throw new HttpError(403, "重试卡片与原交办不符");
  if (r.status === "queued" || r.status === "running") throw new HttpError(409, "这一轮还没完全停下，稍等再点");
});
