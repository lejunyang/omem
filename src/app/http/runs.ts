import { seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { codeDiffView } from "../../loops/coding/code.ts";
import { modelSendStats } from "../../kernel/agent/ai/model-sends.ts";
import { countRuns, getRun, listRuns, runAis, queueReason, runEvents, runUser, shownRun } from "../../kernel/agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbRead } from "../../core/db.ts";
import { spaceFamily } from "../../core/spaces.ts";
import { HttpError } from "../../core/util.ts";
import { can, canAccessRun, canDelegateRun, hasAllSpaces, runAudience, canReadRun, runReadableSpaces } from "../../kernel/identity/permissions.ts";
import { runCards } from "../../kernel/asks/run-cards.ts";
import { interimMessages } from "../../loops/chat/live-progress.ts";
import { canReadConversation, OWNER } from "../../core/users.ts";
import { runKeptFrom, runWrites, visibleRunEvent, writeVisible } from "../../kernel/agent/run/run-writes.ts";
import { checksOfRun } from "../../kernel/agent/answer/check/outputs.ts";
import { itemsOfRun } from "../../context/items/work/materials.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerRunRoutes(server: FastifyInstance, app: App) {
  // --------------------------------------------------------------------- runs
  server.get("/api/runs", async (req) => {
    const o = q(z.object({ id: z.string().optional(), kind: z.string().optional(), exclude: z.string().optional(), space: z.string().optional(), status: z.string().optional(), parent: z.string().optional(), all: z.coerce.boolean().optional(), q: z.string().optional(), by: z.string().max(200).optional(), via: z.string().max(40).optional(), ai: z.string().max(80).optional(), model: z.string().max(120).optional(), brief: z.coerce.boolean().optional(), limit: z.coerce.number().optional(), offset: z.coerce.number().optional() }), req.query);
    // Someone other than the owner: their own runs and the ones they may read (src/kernel/identity/permissions.ts).
    const visibleTo = await runAudience(app, who(req));
    const opts = { reviewAudience: await runAudience(app,who(req),"code.review.view"), id: o.id, kind: o.kind, exclude: o.exclude, spaceIds: o.space ? await spaceFamily(app, o.space) : undefined, status: o.status, parentId: o.parent, includeQuiet: o.all, q: o.q, by: o.by, via: o.via, ai: o.ai, model: o.model, visibleTo };
    const runs = await seqMap(await listRuns(app, { ...opts, limit: o.limit, offset: o.offset, brief: o.brief }), async (r) => shownRun(["queued", "running"].includes(r.status) ? { ...r, waiting: await queueReason(app, r) } : r));
    return { runs, total: await countRuns(app, opts) };
  });
  // Assistants (agents/assistants.ts): the main one and the bots of lark.bots, each someone's. Members add and manage their own.
  server.get("/api/assistants", async (req) => {
    const { listAssistants } = await import("../../loops/chat/assistants.ts");
    const { assistantChannel } = await import("../../loops/chat/channel-points.ts");
    const me = who(req);
    return { assistants: (await listAssistants(app)).map((a) => ({ ...a, appId: me === OWNER || a.userId === me ? a.appId : null, ownerOpenId: me === OWNER || a.userId === me ? a.ownerOpenId : null, mine: a.userId === me, manage: (me === OWNER || a.userId === me) && a.id !== "main" })), larkEnabled: assistantChannel("lark")?.enabled(app) ?? false };
  });
  server.post("/api/assistants", async (req) => {
    const b = q(z.object({ name: z.string().max(40).optional(), description: z.string().max(200).optional(), agent: z.string().max(80).optional(), appId: z.string().max(80), appSecret: z.string().max(200), ownerOpenId: z.string().max(80).optional() }), req.body);
    return (await import("../../loops/chat/assistants.ts")).createAssistant(app, who(req), b);
  });
  server.post("/api/assistants/scan", async (req) => {
    const b = q(z.object({ name: z.string().max(40).optional(), description: z.string().max(200).optional(), agent: z.string().max(80).optional() }), req.body ?? {});
    return (await import("../../loops/chat/assistants.ts")).scanNewAssistant(app, who(req), b);
  });
  server.patch("/api/assistants/:id", async (req) => {
    const b = q(z.object({ name: z.string().max(40).optional(), description: z.string().max(200).optional(), agent: z.string().max(80).optional(), enabled: z.boolean().optional(), dailyRuns: z.number().int().min(1).max(100000).nullable().optional(), ownerOpenId: z.string().max(80).optional() }), req.body);
    return (await import("../../loops/chat/assistants.ts")).updateAssistant(app, who(req), (req.params as { id: string }).id, b);
  });
  server.delete("/api/assistants/:id", async (req) => (await import("../../loops/chat/assistants.ts")).removeAssistant(app, who(req), (req.params as { id: string }).id));
  // Backends and models of recent runs (the run page's “后端 / 模型” filter), within the runs this person may read.
  server.get("/api/runs/ais", async (req) => ({ backends: await runAis(app, { visibleTo: await runAudience(app, who(req)) }) }));
  server.get("/api/runs/sends", async (req) => {
    const { days } = q(z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }), req.query);
    // Instance totals have no user or space to filter by.
    if (await runAudience(app, who(req))) return { daily: [], bySite: [], byTask: [], byLane: [] };
    return modelSendStats(app, days);
  });
  // People behind recent runs (the run page's “触发人” filter); someone other than the owner sees those of their own runs.
  server.get("/api/runs/triggerers", async (req) => {
    const { triggerers } = await import("../../kernel/runs/run-trigger.ts");
    return { people: await triggerers(app, { visibleTo: await runReadableSpaces(app, who(req)) === null ? undefined : who(req) }) };
  });
  // Coding work, one entry per delegation or branch review (src/loops/coding/tasks/code-works.ts): the run page's “编码” view.
  server.get("/api/code-works", async (req) => {
    const o = q(z.object({ space: z.string().optional(), q: z.string().optional(), ended: z.coerce.boolean().optional(), limit: z.coerce.number().optional() }), req.query);
    const visibleTo = await runAudience(app, who(req), "code.work.view");
    const { readCodeWorks } = await import("../../loops/coding/tasks/code-works.ts");
    return readCodeWorks(app, { spaces: o.space ? await spaceFamily(app, o.space) : undefined, q: o.q, ended: o.ended, limit: o.limit, visibleTo });
  });
  server.get("/api/code-works/:id", async (req) => {
    const visibleTo = await runAudience(app, who(req), "code.work.view");
    const work = await (await import("../../loops/coding/tasks/code-works.ts")).codeWork(app, (req.params as { id: string }).id, visibleTo);
    if (!work) throw new HttpError(404, "没有这次交办");
    return work;
  });
  server.get("/api/agent-work/:id/board", async (req) => {
    const { boardForReader } = await import("../../loops/chat/progress.ts");
    return boardForReader(app, (req.params as { id: string }).id, { user: who(req) });
  });
  const progressQuery = z.object({ summary: z.enum(["true", "false"]).optional(), history: z.enum(["true", "false"]).optional() });
  server.get("/api/runs/:id/progress", async (req, reply) => {
    const { runProgress, progressPage } = await import("../../loops/chat/progress.ts");
    const { history, summary } = q(progressQuery, req.query);
    const page = progressPage(await runProgress(app, (req.params as { id: string }).id, { user: who(req) }, history === "true"));
    reply.header("X-Omem-Total-Usage", JSON.stringify(page.totalUsage));
    return summary === "true" ? page : page.views;
  });
  server.get("/api/items/:id/progress", async (req, reply) => {
    const { itemProgress, progressPage } = await import("../../loops/chat/progress.ts");
    const { history, limit, summary } = q(progressQuery.extend({ limit: z.coerce.number().int().min(1).max(100).optional() }), req.query);
    const page = progressPage(await itemProgress(app, (req.params as { id: string }).id, { user: who(req) }, history === "true", limit));
    reply.header("X-Omem-Total-Usage", JSON.stringify(page.totalUsage));
    return summary === "true" ? page : page.views;
  });
  // Who may read it is checked by the route (src/kernel/identity/routes.ts); its sub-runs only as far as they are readable too.
  server.get("/api/runs/:id", async (req) => dbRead(async () => {
    const id = (req.params as { id: string }).id;
    const o = q(z.object({ after: z.coerce.number().optional() }), req.query);
    const r = await getRun(app, id);
    // A mention run's handling is not its sub-run (it runs as the owner's own work), but it is what came of it.
    const linked = r.kind === "mention" ? [r.output?.handleRun, r.output?.joined].filter((x): x is string => typeof x === "string") : [];
    const audience = { visibleTo:await runAudience(app,who(req)), reviewAudience:await runAudience(app,who(req),"code.review.view") };
    const children = await seqMap([...await listRuns(app, { parentId: id,...audience }), ...await seqFlatMap(linked, x => listRuns(app, { id:x, includeQuiet:true,...audience }))]
      .filter((c,i,rows) => rows.findIndex(child => child.id === c.id) === i), shownRun);
    const showReview = !["code","review"].includes(r.kind) || await canAccessRun(app,who(req),id,"code.review.view");
    const reviewerSpaces = await spacesWithCapability(app,who(req),"code.review.view");
    const diff = r.kind === "code" && showReview ? await codeDiffView(app,id) : null;
    const events = await runEvents(app,id,o.after ?? 0);
    const kept = await runKeptFrom(app, who(req), id);
    const mine = await runUser(app,id) === who(req);
    const boardId = r.input.boardTaskId ? r.parentId : r.output.boardId ?? id;
    const board = typeof boardId === "string" && await one(app.db, "select 1 from agent_work_tasks where work_id=? limit 1", boardId)
      && await canReadRun(app, who(req), boardId) ? { workId: boardId, taskId: r.input.boardTaskId } : undefined;
    return {
      cloudArtifacts: showReview ? await (await import("../../adapters/backends/doubao/doubao.ts")).doubaoArtifacts(app, id) : [],
      can: { operate: await canAccessRun(app, who(req), id, "runs.operate"), edit: (who(req) === OWNER || mine) && await canDelegateRun(app, who(req), id), prompts: who(req) === OWNER || mine },
      board, ...(kept ? { kept } : {}), run: { ...await shownRun(r), ...(!showReview || kept ? {input:{},output:{},error:null} : diff ? { output: diff.output } : {}), waiting: await queueReason(app, r) },
      events: !kept && await hasAllSpaces(app, who(req)) ? events : await seqMap(events, e => visibleRunEvent(app, who(req), e, showReview, kept)), children, patches: diff?.patches.filter(p => !reviewerSpaces || reviewerSpaces.includes(p.space)),
      context: { ...await runContext(app, r, who(req), showReview && !kept && o.after === undefined), ...(kept ? { question: undefined } : {}) },
      writes: kept ? [] : await seqFilter(await runWrites(app, r), w => writeVisible(app, who(req), w)),
      reply: await (await import("../../loops/chat/reply-outcomes.ts")).replyOutcome(app, id)
    };
  }));
  // What one turn of the run sent its agent (agents/prompt-log.ts): the instructions carry the preferences
  // and experience of whoever the run worked for, so only that person and the owner read them.
  server.get("/api/runs/:id/prompts/:seq", async (req) => {
    const { id, seq } = req.params as { id: string; seq: string };
    if (who(req) !== OWNER && await runUser(app, id) !== who(req)) throw new HttpError(403, "只有本人和这次运行为之工作的人能看提示词原文");
    if (await runKeptFrom(app, who(req), id)) throw new HttpError(403, "这次运行用到了别人设成仅私下的内容，提示词只有他自己能看");
    const found = await (await import("../../kernel/agent/prompt/prompt-log.ts")).promptOfEvent(app, id, Number(seq));
    if (!found) throw new HttpError(404, "这次运行没有这条提示词记录");
    return found;
  });
  // What was looked over before it was written, both versions (kernel/agent/answer/check/). As in the run's events, what
  // went out through a tool is shown only to those who read every space; the answer to whoever may read the run.
  server.get("/api/runs/:id/output-checks", async (req) => {
    const { id } = req.params as { id: string }, me = who(req);
    if (await runKeptFrom(app, me, id)) throw new HttpError(403, "这次运行用到了别人设成仅私下的内容，写了什么只有他自己能看");
    const all = await hasAllSpaces(app, me);
    return { checks: (await checksOfRun(app, id)).filter(c => all || c.output === "answer") };
  });
  // The owner read the follow-up and says the label is wrong (agents/reply-outcomes.ts).
  server.post("/api/runs/:id/reply-outcome", async (req) => {
    const b = q(z.object({ label: z.string(), why: z.string().max(400).optional() }), req.body);
    return (await import("../../loops/chat/reply-outcomes.ts")).reviseReply(app, (req.params as { id: string }).id, b.label, "本人", b.why?.trim() || "本人在运行页改的");
  });
  // The sweep of answers (agents/outcome-review.ts, docs/v2/loops/reply-sweep.md): how far it is, and the owner
  // starting it further back (a trial stretch first, `reset` to read a range again, `rejudge` to read again
  // only what another judge than the role's AI read) or stopping that.
  server.get("/api/replies/sweep", async () => dbRead(async () => (await import("../../loops/improve/outcome-review.ts")).sweepStatus(app)));
  server.post("/api/replies/sweep", async (req) => {
    const b = q(z.object({ since: z.string().min(4), until: z.string().optional(), limit: z.number().int().min(1).max(1_000_000).optional(), perDay: z.number().int().min(1).max(5000).optional(), reset: z.boolean().optional(), rejudge: z.boolean().optional() }), req.body);
    return (await import("../../loops/improve/outcome-review.ts")).startSweepJob(app, b);
  });
  server.delete("/api/replies/sweep", async () => (await import("../../loops/improve/outcome-review.ts")).stopSweepJob(app));
  // What the sweep made of the answers: tasks with their answers, and the data looked up, in a period.
  server.get("/api/reply-tasks", async (req) => {
    const o = q(z.object({ from: z.string().optional(), to: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    return (await import("../../loops/improve/outcome-review.ts")).listReplyTasks(app, o);
  });
  server.get("/api/data-queries", async (req) => {
    const o = q(z.object({ from: z.string().optional(), to: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    return (await import("../../loops/improve/outcome-review.ts")).listDataQueries(app, o);
  });
  // Kinds of task (agents/task-types.ts): the sweep defines them as they come up; the owner keeps the list.
  server.get("/api/task-types", async (req) => {
    const o = q(z.object({ all: z.string().optional() }), req.query);
    return (await import("../../kernel/agent/run/task-types.ts")).listTaskTypes(app, { all: o.all === "1" });
  });
  server.post("/api/task-types", async (req) => {
    const b = q(z.object({ name: z.string().min(2).max(40), parent: z.string().max(40).optional(), description: z.string().max(200).default(""), spaces: z.array(z.string()).max(50).optional() }), req.body);
    return (await import("../../kernel/agent/run/task-types.ts")).defineTaskType(app, { ...b, by: "owner" });
  });
  server.put("/api/task-types/:id", async (req) => {
    const b = q(z.object({ name: z.string().min(2).max(40).optional(), description: z.string().max(200).optional(), parent: z.string().max(40).nullable().optional(), spaces: z.array(z.string()).max(50).optional(), status: z.enum(["active", "dropped"]).optional(), mergeInto: z.string().optional(), note: z.string().max(200).nullable().optional() }), req.body);
    return (await import("../../kernel/agent/run/task-types.ts")).updateTaskType(app, (req.params as { id: string }).id, b);
  });
  server.get("/api/code/:id/improve", async (req) => {
    const { improvementOf } = await import("../../loops/improve/improve.ts");
    return improvementOf(app, (req.params as { id: string }).id);
  });
}

/** How many turns of a long conversation a run's page lists, and how many of them come before the run's own. */
const TURNS_SHOWN = 9;
const TURNS_BEFORE = 5;

/**
 * Where a run sits: the conversation it answers in (and whether that is a Feishu topic or a work
 * session of a multi-agent task), the run that started it, and the rounds of the work it is part of.
 */
async function runContext(app: App, r: Awaited<ReturnType<typeof getRun>>, userId: string, includeReply: boolean) {
  const input = r.input as { conversationId?: string; threadId?: string; agentWorkId?: string; sourceRunId?: string };
  const convId = input.conversationId ?? input.threadId ?? null;
  const conv = convId
    ? await one<{ id: string; user_id: string; space_id: string; title: string; channel: string; external_id: string | null; parent_id: string | null; status: string }>(app.db, "select id, user_id, space_id, title, channel, external_id, parent_id, status from conversations where id = ? and (? = 'owner' or user_id=?)", convId, userId, userId)
    : undefined;
  const brief = async (id: string | null | undefined) =>
    id && await canReadRun(app, userId, id) ? await one<{ id: string; kind: string; title: string; status: string; created_at: string }>(app.db, "select id, kind, title, status, created_at from runs where id = ?", id) : undefined;
  const parent = await brief(r.parentId);
  const workId = input.agentWorkId ?? ((r.output as { agentWork?: { askRunId?: string } }).agentWork?.askRunId === r.id ? r.id : undefined);
  const work = workId && userId === OWNER && await canReadRun(app, userId, workId) ? ((await getRun(app, workId)).output as { agentWork?: { title: string; workConversationId: string; rootConversationId: string; rounds: { runId: string; agent: string }[] } }).agentWork : undefined;
  // Other turns in the same conversation: one line of work in Feishu is one conversation here. Only
  // for a run that is itself one of them: a run that merely reports there (someone looking for the
  // owner, a meeting's summary going to the owner's chat with the bot) has nothing to do with what
  // else was said in it. A long conversation shows the turns around this one.
  const turns = conv && r.kind === "ask"
    ? (await all<{ id: string; title: string; status: string; created_at: string }>(
        app.db,
        "select id, title, status, created_at from runs where kind = 'ask' and json_extract(input,'$.conversationId') = ? order by created_at",
        conv.id,
      )).map((x) => ({ id: x.id, title: x.title, status: x.status, createdAt: x.created_at }))
    : [];
  const at = turns.findIndex((t) => t.id === r.id);
  const from = Math.max(0, Math.min(at - TURNS_BEFORE, turns.length - TURNS_SHOWN));
  const conversation = conv
    ? {
        id: conv.id,
        title: conv.title,
        channel: conv.channel,
        topic: !!conv.external_id?.includes("#"),
        work: !!work && work.workConversationId === conv.id,
        parentId: conv.parent_id,
        parentTitle: conv.parent_id ? (await one<{ title: string }>(app.db, "select title from conversations where id = ?", conv.parent_id))?.title ?? null : null,
        /** Whether this run is a turn of the conversation, not only reporting into it. */
        own: at >= 0,
        turns: at < 0 ? [] : turns.slice(from, from + TURNS_SHOWN),
        turnCount: at < 0 ? 0 : turns.length,
      }
    : null;
  // The items this work was done for: later rounds and re-reviews belong to the first round's items.
  const root = (r.input as { continueFrom?: string; codeRunId?: string }).continueFrom ?? (r.input as { codeRunId?: string }).codeRunId ?? r.id;
  const own = (r.input as { itemId?: string }).itemId;
  const itemIds = [...new Set([...(own ? [own] : []), ...(await itemsOfRun(app, root)).map((i) => i.id), ...(await itemsOfRun(app, r.id)).map((i) => i.id)])];
  // An ask turn's title is the start of its messages: the page shows them whole.
  const messageIds = conv && (r.kind === "ask" || r.kind === "front") ? ((r.input as { messageIds?: unknown }).messageIds as string[] | undefined) ?? [] : [];
  const question = messageIds.length
    ? (await all<{ text: string }>(app.db, `select text from messages where conversation_id = ? and role = 'user' and id in (${messageIds.map(() => "?").join(",")}) order by created_at`, conv!.id, ...messageIds)).map((m) => m.text).join("\n\n")
    : "";
  // Event-only clients (including RunActivity) don't need a second copy of the reply.
  const thread = includeReply && conv && await canReadConversation(app, userId, conv) ? conv : undefined;
  const reply = includeReply ? {
    ...await runCards(app, r.id, userId, thread),
    interim: thread && r.output.said ? (await interimMessages(app, r.id, thread.id)).reverse() : [],
  } : undefined;
  return {
    conversation, reply,
    ...(question ? { question } : {}),
    items: await seqFlatMap(await seqFilter(itemIds, id => can(app, userId, "items.view", { kind: "item", id })), async (id) => await one<{ id: string; title: string; status: string }>(app.db, "select id, title, status from items where id = ?", id) ?? []),
    parent: parent ? { id: parent.id, kind: parent.kind, title: parent.title, status: parent.status } : null,
    source: input.sourceRunId ? await brief(input.sourceRunId) ?? null : null,
    work: work
      ? {
          id: workId,
          title: work.title,
          rounds: await seqMap(work.rounds, async (x) => {
            const b = await brief(x.runId);
            return { runId: x.runId, agent: x.agent, kind: b?.kind ?? "agent", status: b?.status ?? "queued", title: b?.title ?? "" };
          }),
        }
      : null,
  };
}
