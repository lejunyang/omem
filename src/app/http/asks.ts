import { seqMap } from "../../core/seq.ts";
import { outcomeBreakdown } from "../../kernel/asks/notify-outcome.ts";
import { approvalStreak, rungOf } from "../../kernel/asks/approval-ladder.ts";
import { toolAlwaysApproves } from "../../agents/tools.ts";
import { addIgnoreRule } from "../../kernel/asks/notify-lessons.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, dbRead } from "../../core/db.ts";
import { outletSettings } from "../../core/config.ts";
import { HttpError } from "../../core/util.ts";
import { canReadRun } from "../../kernel/identity/permissions.ts";
import { OWNER, userName } from "../../core/users.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerAskRoutes(server: FastifyInstance, app: App) {
  // -------------------------------------------------------------------- asks
  // Questions, suggested next steps and approvals from agents (agents/asks.ts).
  server.get("/api/asks", async (req) => {
    const { listAsks } = await import("../../kernel/asks/asks.ts");
    const qs = req.query as { conversation?: string; status?: "pending" | "answered" | "cancelled" };
    // A question someone's assistant asked for them says who.
    return seqMap(await listAsks(app, { conversationId: qs.conversation, status: qs.status, userId: who(req), limit: 100 }), async (a) => (a.askedBy ? { ...a, askedByName: await userName(app, a.askedBy) } : a));
  });
  server.get("/api/asks/:id", async (req) => {
    const { addressedAsk } = await import("../../kernel/asks/asks.ts");
    return addressedAsk(app, (req.params as { id: string }).id, who(req));
  });
  server.post("/api/asks/:id/answer", async (req) => {
    const { answerAsk, addressedAsk } = await import("../../kernel/asks/asks.ts");
    const id = (req.params as { id: string }).id;
    await addressedAsk(app, id, who(req));
    const b = q(z.object({ choice: z.number().int().min(0).nullable().optional(), text: z.string().optional(), value: z.record(z.string(), z.unknown()).optional(), approved: z.boolean().optional() }), req.body);
    return answerAsk(app, id, { ...b, by: who(req) });
  });
  // Views an agent showed under its replies (`show`, docs/v2/kernel/interactive-ui.md).
  server.get("/api/ui/views", async (req) => {
    const conversation = (req.query as { conversation?: string }).conversation;
    if (!conversation) throw new HttpError(400, "要给出 conversation");
    return (await all<{ id: string; run_id: string | null; title: string; components: string; created_at: string }>(app.db, "select id, run_id, title, components, created_at from ui_views where conversation_id = ? and user_id = ? order by created_at", conversation, who(req))).map((v) => ({
      id: v.id, runId: v.run_id, title: v.title, components: JSON.parse(v.components), createdAt: v.created_at,
    }));
  });
  // An interactive page (`ui_page`): the document a sandboxed frame shows, with the host's policy and bridge.
  server.get("/api/ui/pages/:id", async (req) => {
    const { getPage, pageDocument } = await import("../../kernel/asks/ui-pages.ts");
    const version = Number((req.query as { version?: string }).version) || undefined;
    const p = await getPage(app, (req.params as { id: string }).id, who(req), version);
    return { id: p.id, version: p.version, versions: p.versions, title: p.title, createdAt: p.createdAt, document: pageDocument(p.html) };
  });
  // The owner does not need this question any more: it closes like a lapsed one (its Feishu card keeps
  // the record, without buttons). The host's decision cards (a flow's gate, a delegation's review) are
  // answered where they are: dropping one would only leave its work waiting.
  server.post("/api/asks/:id/dismiss", async (req) => {
    const { getAsk, lapseAsk } = await import("../../kernel/asks/asks.ts");
    const id = (req.params as { id: string }).id;
    const a = await getAsk(app, id);
    if (a.userId !== who(req)) throw new HttpError(404, "没有这个提问");
    if (a.status !== "pending") throw new HttpError(409, "这个提问已经结束了");
    // A sync conflict card may simply lapse: the worktree stays as it is (the owner or the assistant already dealt with it).
    const handler = a.handler;
    if (handler && handler !== "code-sync") throw new HttpError(409, "这是流程或交办等着的决定，在它的卡片或页面上回答");
    await lapseAsk(app, id, "本人说不用了");
    return getAsk(app, id);
  });
  // The owner (or the assistant on their word) restates a waiting question in sections: the card is
  // redrawn in place. A coding task's card keeps its record: the restated part is the task's question.
  server.post("/api/asks/:id/question", async (req) => {
    const { addressedAsk, reviseAsk } = await import("../../kernel/asks/asks.ts");
    const { checkBrief } = await import("../../loops/supervise/brief.ts");
    const id = (req.params as { id: string }).id;
    const a = await addressedAsk(app, id, who(req));
    if (a.userId !== who(req)) throw new HttpError(404, "没有这个提问");
    if (a.handler === "skill-share") throw new HttpError(409, "技能正文由提议人确认，修改请重新提交");
    const question = q(z.object({ question: z.string().trim().min(1).max(6000) }), req.body).question;
    checkBrief(question, "问题");
    const c = await one<{ handler: string | null; workId: string | null; seq: number | null }>(app.db, "select json_extract(context, '$.handler') handler, json_extract(context, '$.workId') workId, json_extract(context, '$.seq') seq from asks where id = ?", id);
    if (c?.handler === "code-task" && c.workId && c.seq) {
      const t = await import("../../loops/coding/tasks/code-tasks.ts");
      const task = await t.updateTask(app, c.workId, c.seq, { question });
      return reviseAsk(app, id, await t.ownerQuestionText(app, task));
    }
    return reviseAsk(app, id, question);
  });
  server.post("/api/asks/:id/draft", async (req) => {
    const { saveDraft } = await import("../../kernel/asks/asks.ts");
    await saveDraft(app, (req.params as { id: string }).id, who(req), (req.body as { draft?: unknown } | null)?.draft);
    return { ok: true };
  });
  // One question or view on its own page (`#/ui/<id>`): what a Feishu card or a text chat links to.
  server.get("/api/ui/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const v = await one<{ id: string; run_id: string | null; conversation_id: string | null; user_id: string; title: string; components: string; created_at: string }>(app.db, "select * from ui_views where id = ?", id);
    if (v) {
      // A view only shows: whoever may read the run it came from sees it too (the owner, a member who
      // asked in the group the card went to); an ask stays theirs to answer.
      const me = who(req);
      if (v.user_id !== me && me !== OWNER && !(v.run_id && await canReadRun(app, me, v.run_id)))
        throw new HttpError(404, "看不了这组内容：它属于别人的对话，你没有查看那次对话的权限。需要的话请发起对话的人转给你。");
      return { type: "view", view: { id: v.id, runId: v.run_id, conversationId: v.conversation_id, title: v.title, components: JSON.parse(v.components), createdAt: v.created_at } };
    }
    const { addressedAsk, draftOf } = await import("../../kernel/asks/asks.ts");
    const a = await addressedAsk(app, id, who(req));
    // A change the assistant made to how it works: the full before/after, already decoded and with keys left out.
    const change = a.handler === "behavior-change" ? await (await import("../../loops/improve/behavior-changes.ts")).behaviorChangeView(app, id) : null;
    return { type: "ask", ask: { ...a, draft: a.userId === who(req) ? await draftOf(app, id) : null, ...(a.askedBy ? { askedByName: await userName(app, a.askedBy) } : {}) }, ...(change ? { change } : {}) };
  });

  server.get("/api/approvals/ladder", async req => seqMap([...new Set([...app.config.approvals.tools, ...(app.config.approvals.report ?? [])])], async (tool) => ({ tool, rung: toolAlwaysApproves(tool) ? "ask" : rungOf(app, tool), streak: await approvalStreak(app, tool, who(req)) })));
  server.get("/api/notify/outlets", async req => dbRead(async () => {
    const { listOutlets } = await import("../../kernel/modules/plugins/services/notifier.ts");
    const { user } = q(z.object({ user: z.string().min(1).optional() }), req.query);
    return { outlets: await listOutlets(app, who(req), user) };
  }));
  server.put("/api/notify/outlets", async req => {
    const b = q(z.object({ userId: z.string().optional(), outlets: outletSettings }).strict(), req.body);
    const { setOutlets } = await import("../../kernel/modules/plugins/services/notifier.ts");
    return setOutlets(app, who(req), b);
  });
  server.post("/api/notify/outlets/:id/test", async req => {
    const { testOutlet } = await import("../../kernel/modules/plugins/services/notifier.ts");
    return testOutlet(app, (req.params as {id:string}).id, who(req));
  });
  server.get("/api/notifications/outcomes", async (req) => {
    const { days } = q(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
    return outcomeBreakdown(app, who(req), days);
  });
  server.post("/api/notifications/outcomes/ignore", async (req) => {
    const { sourceId } = q(z.object({ sourceId: z.string().min(1) }), req.body);
    const s = await one<{ title: string }>(app.db, "select title from sources where id = ? and kind = 'chat' and deleted_at is null", sourceId);
    if (!s) throw new HttpError(404, "没有这个会话材料");
    const rule = await addIgnoreRule(app, who(req), `${s.title} 里的消息不用提醒我，点名我或限时的事除外`, s.title);
    return { rule };
  });
}
