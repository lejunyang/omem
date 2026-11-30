import type { App } from "../core/app.ts";
import { one, run as exec } from "../core/db.ts";
import { notify } from "../core/notify.ts";
import { json, localStamp, truncate, webLink } from "../core/util.ts";
import { isQuotaMessage, outOfQuotaList } from "./capacity.ts";
import { roundText, workRootOf, workTitle } from "./code-tasks.ts";
import { isBackendDown, isRetryableAgentError } from "./runner.ts";
import type { Run } from "./runs.ts";
import { isAgentRunError } from "./types.ts";

/**
 * A coding round stopped on an error. What the owner is told is why, in a sentence, and what it
 * takes to go on; the backend's own words (often a JSON error) stay on the run's page.
 *
 * Several delegations stopping for the same reason within a short while — the account's quota ran
 * out while seven of them were coding — are one notification that lists them: each later stop
 * updates the one already sent (`replaces`) instead of pinging again.
 */

export type StopCause = "quota" | "busy" | "down" | "other";

/** How long stops of the same cause keep going into the notification already sent. */
export const STOP_WINDOW_MS = 30 * 60_000;

/** Why the backends gave up, by the classifications the runner already goes by (runner.ts, capacity.ts), through the error's causes. */
export function stopCause(error: unknown): StopCause {
  const chain: unknown[] = [];
  for (let e: unknown = error; e instanceof Error && chain.length < 5; e = e.cause) chain.push(e);
  const any = (test: (e: Error) => boolean) => chain.some((e) => test(e as Error));
  if (any((e) => (isAgentRunError(e) ? e.kind === "quota" : isQuotaMessage(e.message)))) return "quota";
  if (any((e) => isRetryableAgentError(e))) return "busy";
  if (any((e) => isBackendDown(e))) return "down";
  return "other";
}

type Stopped = { rootId: string; runId: string; title: string; round: string };
type Group = { id: string; at: string; works: Stopped[] };

const stamp = (app: App, iso: string) => localStamp(iso, app.config.timezone, { short: true });

function why(app: App, cause: Exclude<StopCause, "other">): string {
  if (cause === "busy") return "AI 后端排队太久没排上，也没有别的不低于原档位的后端可换（不会降档去用更弱的模型）。";
  if (cause === "down") return "AI 后端中途断了，重试和换后端都没接上。";
  // The accounts marked spent right now (a queue that gave up is marked the same way, and is not this).
  const spent = outOfQuotaList(app).filter((e) => (e as { reason?: string }).reason !== "queue");
  const names = spent.map((e) => `${"model" in e && e.model ? `${e.account} 的 ${e.model}` : e.source}（${stamp(app, e.until)} 恢复）`);
  return `${names.length ? names.join("、") : "AI 后端"}的额度用完了，没有别的不低于原档位的后端可换。`;
}

const TITLE: Record<Exclude<StopCause, "other">, string> = { quota: "AI 额度用完", busy: "AI 后端排不上", down: "AI 后端断了" };
const GO_ON: Record<Exclude<StopCause, "other">, string> = {
  quota: "额度恢复后不会自己接着跑：到时在交办页点“重试”，或跟助手说继续，会接着上次的进度做。",
  busy: "过一会儿在交办页点“重试”，或跟助手说继续，会接着上次的进度做。",
  down: "过一会儿在交办页点“重试”，或跟助手说继续，会接着上次的进度做。",
};

/** Tell the owner a coding round stopped (not on their own word): merged with the stops of the same cause just before. */
export function notifyCodeStop(app: App, run: Run, error: Error, userId: string) {
  const cause = stopCause(error);
  const rootId = workRootOf(app, run.id);
  const me: Stopped = { rootId, runId: run.id, title: workTitle(app, run.id) || run.title, round: roundText(run) };
  const link = `#/runs/${run.id}`;
  if (cause === "other") {
    // Its own words, once: there is no telling what it shares with another delegation's error.
    const said = truncate(error.message.split("\n")[0].trim(), 200);
    notify(app, { userId, runId: run.id, title: `编码停下：${me.title}`, body: `${me.round ? `${me.round}，` : ""}编码 Agent 出错停下了：${said}\n\n已提交的改动都留着。看一下原因，在交办页点“重试”接着做；完整的报错在运行页。`, link });
    return;
  }
  const key = `code-stop:${userId}:${cause}`;
  const before = json<Group | null>(one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value ?? "null", null);
  const fresh = before && Date.now() - Date.parse(before.at) < STOP_WINDOW_MS ? before : null;
  const works = [...(fresh?.works ?? []).filter((w) => w.rootId !== rootId), me];
  const list = works.map((w) => `- [${w.title}](${webLink(app, `#/code/${w.runId}`)})${w.round ? `（${w.round}）` : ""}`).join("\n");
  const body = [
    why(app, cause),
    works.length > 1 ? `这 ${works.length} 个交办停在编码中途，已提交的改动都留着：\n${list}` : `${me.round ? `${me.round}` : "这次交办"}停在编码中途，已提交的改动都留着。`,
    GO_ON[cause],
  ].join("\n\n");
  const title = works.length > 1 ? `${TITLE[cause]}，${works.length} 个交办停下` : `${TITLE[cause]}，交办停下：${me.title}`;
  const send = (replaces?: string) => notify(app, { userId, runId: run.id, title, body, link: works.length > 1 ? "#/code" : link, tone: "warning", ...(replaces ? { replaces } : {}) });
  let sent;
  try {
    sent = send(fresh?.id);
  } catch {
    // The earlier one is gone (cleared, another user's): this one stands on its own.
    sent = send();
  }
  exec(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", key, JSON.stringify({ id: sent.id, at: sent.at, works } satisfies Group));
}
