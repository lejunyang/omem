import { seqFlatMap } from "../../../../core/seq.ts";
import { larkOutputRecalled } from "./recall-outputs.ts";
import { resolveCitationsSync } from "../../../../kernel/channels/citations.ts";
import { plainLabel } from "./card-links.ts";
import { createHash } from "node:crypto";
import { botOfChannel, withBot } from "../bot-context.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, dbTurnAtFirstQuery, dbEvent, dbAfter } from "../../../../core/db.ts";
import { truncate, webBase, webLink } from "../../../../core/util.ts";
import { getRun, type Run } from "../../../../kernel/agent/run/runs.ts";
import { findPeer, nodeId } from "../../../../kernel/peers/peers.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { progressMessages, refreshWork, workInConversation, type AgentWork } from "../../../../context/work/agent-work.ts";
import { buildCard, sendLark, updateLarkCard } from "../messages/lark-send.ts";

/**
 * One progress card per multi-agent work, in its Feishu topic, updated in place (settings → AI →
 * 过程消息 = milestones). The rounds' reports and the coordination replies that only moved the work
 * on stay in the work conversation (agent-work.ts onlyMovedOn); this card is what the owner sees of
 * them: which round, who is working on what, the latest thing it did, and the run page.
 */

type Saved = { messageId?: string; fp?: string };
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);

/** The work a run belongs to: a round, a coordination turn, or any turn in the work's own conversation. */
async function workIdOf(app: App, r: Run): Promise<string | null> {
  const input = r.input as { agentWorkId?: string; coordinate?: { workId?: string } };
  if (r.kind === "agent" && input.agentWorkId) return input.agentWorkId;
  if (r.kind === "ask" && input.coordinate?.workId) return input.coordinate.workId;
  if (r.kind === "ask" && r.lane) return (await workInConversation(app, r.lane))?.askRunId ?? null;
  return null;
}

const firstLine = (s: string) => truncate((s.split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "").trim(), 60);

/** The latest thing a run did: a tool it called or a status it reported. */
async function lastStep(app: App, runId: string): Promise<string> {
  const e = await one<{ type: string; data: string }>(app.db, "select type, data from run_events where run_id = ? and type in ('tool', 'status') order by seq desc limit 1", runId);
  if (!e) return "";
  const d = JSON.parse(e.data || "{}") as { title?: string; text?: string };
  return truncate(String((e.type === "tool" ? d.title : d.text) ?? "").replace(/\s+/g, " ").trim(), 80);
}

/** What the card shows, from the database alone (testable without Feishu). */
export async function workProgressView(app: App, work: AgentWork): Promise<{ live: boolean; lines: string[]; link: string | null }> {
  const live = await all<{ id: string; kind: string; status: string; input: string }>(
    app.db,
    "select id, kind, status, input from runs where status in ('queued', 'running') and ((kind = 'agent' and json_extract(input, '$.agentWorkId') = ?) or (kind = 'ask' and lane = ?)) order by created_at",
    work.askRunId,
    work.workConversationId,
  );
  const active = live.find((r) => r.status === "running") ?? live[0];
  const rounds = work.rounds.length;
  const last = work.rounds.at(-1);
  let status: string;
  let stepOf: string | undefined = active?.id ?? last?.runId;
  if (active?.kind === "agent") {
    const input = JSON.parse(active.input) as { spec?: string; task?: string };
    status = `${!input.spec || input.spec === "assistant" ? "助手" : input.spec} ${active.status === "running" ? "在做" : "排队中"}：${firstLine(input.task ?? "")}`;
  } else if (active) {
    const input = JSON.parse(active.input) as { coordinate?: unknown; wake?: unknown };
    status = input.coordinate ? "主助手在看报告、决定下一步" : input.wake ? "主助手按之前设的唤醒接着做" : "主助手在回复你";
  } else {
    stepOf = undefined;
    const lastRun = last ? await one<{ status: string; error: string | null }>(app.db, "select status, error from runs where id = ?", last.runId) : null;
    status = work.awaitingUser ? "停下了，等你回复" : lastRun?.status === "failed" && !interrupted(lastRun.error) ? "最近一次失败了，主助手的说明在下面" : "结论或问题已发在下面；回复这个话题可以接着做";
  }
  const parallel = live.filter(r => r.kind === "agent").slice(0,6).map(r => {
    const input = JSON.parse(r.input) as { spec?: string; task?: string; boardDevice?: { device: string; mode: string } };
    const device = input.boardDevice;
    const name = device ? findPeer(app,device.device)?.back?.name ?? device.device : nodeId(app);
    return `- ${firstLine(input.task ?? "")} · ${!input.spec || input.spec === "assistant" ? "助手" : input.spec} · ${name}${device?.mode === "borrow" ? "（借后端）" : device?.mode === "remote" ? "（在对方跑）" : ""}`;
  });
  // What each piece of work was, not “round 3 assistant”: parallel pieces are not rounds.
  const history = await seqFlatMap(work.rounds.slice(-6), async (r) => {
    if (live.some((x) => x.id === r.runId)) return [];
    const row = await one<{ status: string; error: string | null; input: string }>(app.db, "select status, error, input from runs where id = ?", r.runId);
    const input = JSON.parse(row?.input ?? "{}") as { spec?: string; task?: string };
    const state = row?.status === "done" ? "完成" : row?.status === "cancelled" ? "已停" : interrupted(row?.error) ? "被服务重启打断" : row?.status === "failed" ? "失败" : "排队中";
    const who = r.agent && r.agent !== "assistant" ? `${r.agent}：` : "";
    return [`- ${who}${firstLine(input.task ?? "") || "（没有说明）"} · ${state}`];
  });
  const step = stepOf ? await lastStep(app, stepOf) : "";
  const link = active?.id ?? last?.runId ?? null;
  return {
    live: !!active,
    lines: [
      `**${status}**${rounds > 1 ? ` · 共分出 ${rounds} 次` : ""}`,
      ...(step ? [`最近：${step}`] : []),
      ...parallel,
      ...(history.length ? ["", ...history] : []),
    ],
    link: link ? webLink(app, `#/runs/${link}`) : null,
  };
}

/** A run cut off by a restart (its work was picked up again), not one that failed at its task. */
const interrupted = (error: string | null | undefined) => !!error && /服务重启/.test(error);

async function cardOf(app: App, work: AgentWork) {
  const v = await workProgressView(app, work);
  return buildCard({
    title: truncate(`进度 · ${plainLabel(work.title)}`, 60),
    color: v.live ? "wathet" : "green",
    blocks: [
      { markdown: await resolveCitationsSync(app, v.lines.join("\n"), { runId: work.askRunId, directOnly: true, keepLabel: true }) },
      { note: `${v.link && webBase(app) ? `[在网页看各次的报告和过程](${v.link}) · ` : ""}这里只在做完、要你决定或卡住时发消息` },
    ],
  });
}

const savedOf = async (app: App, workId: string) => ((await getRun(app, workId)).output.workProgress as Saved | undefined) ?? {};
async function save(app: App, workId: string, s: Saved) {
  await run(app.db, "update runs set output = json_set(coalesce(output, '{}'), '$.workProgress', json(?)) where id = ?", JSON.stringify(s), workId);
}

const flights = new WeakMap<App, Map<string, Promise<void>>>();

/** Create or update the work's card in its topic. Nothing before the topic exists, nothing in `all` mode. */
export function flushWorkProgress(app: App, workId: string): Promise<void> {
  let map = flights.get(app);
  if (!map) flights.set(app, (map = new Map()));
  const prev = map.get(workId) ?? Promise.resolve();
  const next = prev.then(() => dbAfter(() => flush(app, workId))).catch((e) => console.warn(`[omem] 工作进度卡片更新失败：${(e as Error).message}`));
  map.set(workId, next);
  void next.finally(() => { if (map!.get(workId) === next) map!.delete(workId); });
  return next;
}

async function flush(app: App, workId: string) {
  if (progressMessages(app) !== "milestones") return;
  const work = await refreshWork(app, workId);
  if (!work || work.supersededBy) return;
  const t = await findThread(app, work.workConversationId);
  if (!t || !(t.channel === "lark" || t.channel.startsWith("lark:")) || !t.key?.includes("#")) return;
  const card = await cardOf(app, work);
  const fp = hash(JSON.stringify(card));
  const s = await savedOf(app, workId);
  if (s.fp === fp) return;
  const bot = botOfChannel(t.channel);
  const chatId = t.key.split("#")[0];
  if (await larkOutputRecalled(app, work.askRunId)) return;
  await withBot(bot, async () => {
    if (s.messageId) {
      await updateLarkCard(s.messageId, card);
      await save(app, workId, { messageId: s.messageId, fp });
      return;
    }
    const anchor = t.settings.lastMessageId;
    if (!anchor) return;
    const sent = await sendLark({ chatId, replyTo: anchor, inThread: true, purpose: "progress", conversationId: t.id, runId: work.askRunId }, { card });
    await save(app, workId, { messageId: sent.messageId, fp });
  });
}

const registered = new WeakSet<App>();

/** Follow the runs of every work: a status change updates the card soon, a step within a few seconds. */
export function watchWorkProgress(app: App, delays = { status: 500, step: 8000 }) {
  if (registered.has(app)) return () => {};
  registered.add(app);
  const workOf = new Map<string, string | null>();
  const timers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  const schedule = (workId: string, ms: number) => {
    const due = Date.now() + ms;
    const cur = timers.get(workId);
    if (cur && cur.at <= due) return;
    if (cur) clearTimeout(cur.timer);
    const timer = setTimeout(() => {
      timers.delete(workId);
      dbEvent(() => flushWorkProgress(app, workId));
    }, ms);
    timer.unref?.();
    timers.set(workId, { at: due, timer });
  };
  const listener = (e: { type: string; runId?: string; status?: string }) => dbTurnAtFirstQuery(async () => {
    if (!e.runId || (e.type !== "run" && e.type !== "run-event")) return;
    if (progressMessages(app) !== "milestones") return;
    try {
      let workId = workOf.get(e.runId);
      if (workId === undefined) {
        workId = await workIdOf(app, await getRun(app, e.runId));
        workOf.set(e.runId, workId);
      }
      if (e.type === "run" && ["done", "failed", "cancelled"].includes(e.status ?? "")) workOf.delete(e.runId);
      if (workId) schedule(workId, e.type === "run" ? delays.status : delays.step);
    } catch {}
  });
  app.events.on("event", listener);
  return () => {
    app.events.off("event", listener);
    for (const t of timers.values()) clearTimeout(t.timer);
    registered.delete(app);
  };
}
