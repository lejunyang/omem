import { selectedCredential } from "../credentials/credentials.ts";
import { one, dbTurn, dbEvent, withinTx } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { sha256, truncate } from "../../../core/util.ts";
import { turnSpaceFor, userName } from "../../../core/users.ts";
import type { AcpHandle } from "../acp/acp.ts";
import type { PreparedRun } from "../run/runner.ts";
import { createRun, runsInLane } from "../run/runs.ts";
import { backgroundThreads, findThread, type guestSender, summaryMessages, type Thread } from "./threads.ts";
import { revokeToolToken, toolContextForToken } from "../../../agents/tools.ts";
import { injectSayNudge, sayAllowed } from "../../../loops/chat/say.ts";
import { personSessions, type PersonSession } from "./person-sessions.ts";
import { accountTag } from "../sandbox/sandbox.ts";
import { hostAccess } from "../host/host-access.ts";

/** `person`: whose agent session the process holds (person-sessions.ts); null for a turn no one person owns. */
/** `turn`: the run whose turn the process is on now, which says how its requests wait in an API key's queue (ai-relay-addr.ts answerRelay). */
export type Live = { threadId: string; person: string | null; key: string; handle: AcpHandle; token: string; timer?: NodeJS.Timeout; lastUsed: number; busy: boolean; turn: { runId: string } };
/** One live process per thread: another person's turn releases it and resumes or starts their own session. */
export const live = new Map<string, Live>();
export const liveFor = (threadId: string, person: string | null) => {
  const l = live.get(threadId);
  return l && person && l.person === person ? l : undefined;
};

export async function release(threadId: string) {
  const l = live.get(threadId);
  if (!l) return;
  live.delete(threadId);
  clearTimeout(l.timer);
  l.handle.close();
  await revokeToolToken(l.token);
}

/** The process exits: nothing more can be waited for, the agents end with it. */
export function closeAll() {
  for (const l of live.values()) l.handle.close();
}

export async function releaseAll() {
  for (const id of [...live.keys()]) await release(id);
}

export function liveSessionInfo(threadId: string) {
  const l = live.get(threadId);
  return l ? { agent: l.handle.agent, sessionId: l.handle.sessionId, idleSeconds: Math.round((Date.now() - l.lastUsed) / 1000), busy: l.busy } : null;
}
export async function releaseThreadSession(threadId: string) {
  await release(threadId);
}

/**
 * New words for a conversation whose turn is running: hand them to the agent at once when it takes
 * words mid-turn (codex-acp steering), instead of at the turn's next omem tool call (steer.ts).
 * False when there is no such turn, the agent cannot, or the words belong to someone else's turn.
 */
export async function steerLiveTurn(app: App, threadId: string) {
  const l = live.get(threadId);
  if (!l?.busy || !l.handle.alive()) return false;
  const running = await one<{ id: string }>(app.db, "select id from runs where lane = ? and kind = 'ask' and status = 'running' limit 1", threadId);
  if (!running) return false;
  const { injectSteering } = await import("../../../loops/chat/steer.ts");
  const ctx = await toolContextForToken(app, l.token);
  return injectSteering(app, running.id, text => l.handle.steer(text), !!ctx && ctx.runId === running.id && sayAllowed(ctx));
}

/**
 * Try the active ACP prompts on the worker's minute tick. Other backends get the note at a tool call.
 * Not while the agent runs a command: words arriving then made Claude Code move the command to the
 * background, and the turn later ended to wait on it. The next tick after the command, or the next omem
 * tool result, carries the reminder instead.
 */
export async function nudgeLiveTurns(app: App) {
  await Promise.all([...live.values()].map(async l => dbTurn(async () => {
    if (!l.busy || !l.handle.alive() || l.handle.runningCommand?.()) return;
    const ctx = await toolContextForToken(app, l.token);
    if (ctx?.runId && sayAllowed(ctx)) await injectSayNudge(app, ctx.runId, text => l.handle.steer(text));
  })));
}

export async function keepAlive(app: App, l: Live) {
  clearTimeout(l.timer);
  l.lastUsed = Date.now();
  const minutes = app.config.sessions.liveMinutes;
  if (minutes <= 0) return release(l.threadId);
  // 回调可能已经排队，清掉定时器也撤不回。只回收这一次空闲的进程。
  const timer = setTimeout(() => dbEvent(async () => {
    if (live.get(l.threadId) !== l || l.busy || l.timer !== timer) return;
    await release(l.threadId);
    await maybeSummarize(app, l.threadId, 3);
  }), minutes * 60_000);
  l.timer = timer.unref();
  // Least recently used goes first when too many are open.
  const max = app.config.sessions.maxLive;
  while (live.size > max) {
    const victim = [...live.values()].filter((x) => !x.busy).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!victim) break;
    await release(victim.threadId);
    await maybeSummarize(app, victim.threadId, 3);
  }
}

/** Queue a summary refresh when enough has happened since the last one. */
export async function maybeSummarize(app: App, threadId: string, minNew = 10) {
  const t = await findThread(app, threadId);
  if (!t) return null;
  // 上次还有没整理完的批次，最后只剩一两条也要能接上。
  const needed = t.summaryAt && t.settings.summaryCursor?.pending ? 1 : minNew;
  if ((await summaryMessages(app, t, needed)).length < needed) return null;
  // 只有够一批才取写锁。命令行和服务可能共用同一份库，检查排队和入队必须在一个事务里。
  return withinTx(app.db, async () => {
    const lane = `summary:${t.id}`;
    if ((await runsInLane(app, lane)).length) return null;
    const latest = await findThread(app, t.id);
    if (!latest || latest.id !== t.id || latest.userId !== t.userId || latest.summaryAt !== t.summaryAt
      || latest.settings.summaryCursor?.messageId !== t.settings.summaryCursor?.messageId) return null;
    const spaceId = await turnSpaceFor(app, latest.userId, latest.spaceId);
    return createRun(app, { kind: "thread-summary", title: `整理会话摘要：${truncate(latest.title, 30)}`, spaceId, userId: latest.userId, lane, input: { threadId: t.id } });
  });
}

export async function sessionForTurn(app: App, t: Thread, guestSenderId: ReturnType<typeof guestSender>, userId: string, space: string) {
  // A turn answering a colleague in a group (ownerPresent gated / free) runs with the guest setting.
  const guestTurn = guestSenderId !== undefined;
  // Whose agent session this turn continues (person-sessions.ts): never another person's. A colleague
  // is told apart by their Feishu id; several unidentified askers get no session to come back to.
  const person = guestTurn ? (guestSenderId ? `guest:${guestSenderId}` : null) : userId;
  const stored = person ? (await personSessions(app, t)).find((e) => e.person === person) : undefined;
  // A running backend remembers the previous prompt. Rotate it if access to linked history changed.
  let historyScope: string | undefined;
  if (t.parentId || t.settings.links?.length) {
    const { parent, links } = await backgroundThreads(app, t, guestTurn ? null : userId);
    historyScope = JSON.stringify([parent?.id, ...links.map(link => link.id)]);
  }
  const mine = stored && (!stored.state.space || stored.state.space === space)
    && stored.state.historyScope === historyScope ? stored : undefined;
  const maxTurns = app.config.sessions.maxTurns;
  const who = guestTurn ? "提问的同事" : userId === "owner" ? "本人" : await userName(app, userId);
  return { guestTurn, person, stored, mine, historyScope, maxTurns, who };
}

export function sessionKeys(app: App, mine: PersonSession | undefined, label: string, userId: string, specified: boolean, approvedStep: boolean) {
  // Tool tokens are scoped to the sender, so each person gets their own agent session.
  // A member's own account (agents/accounts.ts) is part of the key: a session never continues under another account.
  const keyOf = ({ profile: p, cwd }: PreparedRun) => {
    const use = selectedCredential(p);
    // A continuation on the confirmed model still belongs to the session opened with its input name.
    const model = mine?.state.model && mine.state.model === p.model && mine.key.split("|")[0] === p.id ? mine.key.split("|")[3] : p.model;
    return `${p.id}|${label}|${cwd}|${model ?? ""}|${p.effort ?? ""}${userId === "owner" ? "" : `|${userId}`}${accountTag(p) ? `|${accountTag(p)}` : ""}${use ? `|credential:${use.kind}` : ""}${specified ? "|member-specified" : ""}${approvedStep ? "|item-step" : ""}`;
  };
  // A token can be retargeted. A process keeps the servers and access it had at startup.
  // Apply the same check as restart recovery before reusing it, without retaining raw env values.
  const liveKey = async (selected: PreparedRun) => sha256(JSON.stringify([
    keyOf(selected), selected.profile.env, selected.fullAccess, selected.backendFull, selected.acpWritable,
    (await hostAccess(app, selected.token, selected.profile))?.digest,
  ]));
  const cloudKey = (selected: PreparedRun) => ["http", "cloud-cli"].includes(selected.capabilities.omemAccess)
    ? "|http:" + [selected.capabilities.cloudHttp, ...selected.tools].join(",") : "";
  return { keyOf, liveKey, cloudKey };
}
