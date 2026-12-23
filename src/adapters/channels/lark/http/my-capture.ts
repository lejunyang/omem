import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { captureConditions, captureRulePatch, captureSettingSchema, notKept, orderCaptureRules, removeCaptureRule } from "../../../../kernel/identity/capture/rules.ts";
import { q, who } from "../../../../kernel/http/request.ts";
import { KEPT_KINDS, kept } from "../personal/kept.ts";
import { chooseJudge, judgeView } from "../../../../kernel/identity/capture/judge-model.ts";
import { sayApplies } from "../personal/misjudged.ts";
import { lookUpTarget, myCapture, myChats, saveMyRule, setMine, tryRule, trySentence } from "../personal/my-capture.ts";

/** Everyone their own (docs/v2/context/capture-privacy.md 第 3 节): the owner and the members the same way. */
export function registerMyCapture(server: FastifyInstance, app: App) {
  const ruleId = (req: { params: unknown }) => (req.params as { id: string }).id;
  server.get("/api/lark/my-capture", async (req) => myCapture(app, who(req)));
  // Recent chats from Feishu's list, each with what is done with it and why. Nothing said in them is read.
  server.get("/api/lark/my-capture/chats", async (req) => ({ chats: await myChats(app, who(req)) }));
  server.put("/api/lark/my-capture/setting", async (req) => {
    const b = q(captureSettingSchema.pick({ name: true, collect: true, scope: true }).extend({ target: z.string().trim().min(1).max(1000) }), req.body);
    return setMine(app, who(req), b.target, { name: b.name, collect: b.collect, scope: b.scope });
  });
  server.post("/api/lark/my-capture/rules", async (req) => ({ rule: saveMyRule(app, who(req), q(captureRulePatch, req.body)) }));
  server.put("/api/lark/my-capture/rules/:id", async (req) => ({ rule: saveMyRule(app, who(req), q(captureRulePatch, req.body), ruleId(req)) }));
  server.delete("/api/lark/my-capture/rules/:id", async (req) => ({ removed: removeCaptureRule(app, who(req), ruleId(req)) }));
  server.put("/api/lark/my-capture/order", async (req) => ({ rules: orderCaptureRules(app, who(req), q(z.object({ ids: z.array(z.string()).max(1000) }), req.body).ids) }));
  server.post("/api/lark/my-capture/try", async (req) => tryRule(app, who(req), q(z.object({ conditions: captureConditions }), req.body).conditions));
  // The same for its sentence: a few of their newest messages go to the model that judges for them.
  server.post("/api/lark/my-capture/try-sentence", async (req) => trySentence(app, who(req), q(z.object({ conditions: captureConditions }), req.body).conditions));
  // Which model judges the sentences, within what the owner allows; and the chats of theirs none reads.
  server.put("/api/lark/my-capture/judge", async (req) => {
    chooseJudge(app, who(req), q(z.object({ use: z.string().max(200).nullable().optional(), chat: z.object({ id: z.string().regex(/^oc_[\w-]+$/), name: z.string().max(500), off: z.boolean() }).optional() }), req.body));
    return judgeView(app, who(req));
  });
  // One a model judged: whether the rule is for it, in their own word.
  server.post("/api/lark/my-capture/judged", async (req) => {
    const { applies, ...what } = q(z.object({ kind: z.enum(["chat", "doc", "event", "meeting"]), target: z.string().min(1).max(1000), messageId: z.string().max(200).default(""), rule: z.string().min(1).max(100), applies: z.boolean() }), req.body);
    return sayApplies(app, who(req), what, applies);
  });
  // A link pasted into a rule being written: the id conditions compare with, and what it is called.
  server.post("/api/lark/my-capture/target", async (req) => lookUpTarget(app, who(req), q(z.object({ link: z.string().trim().min(1).max(1000) }), req.body).link));
  // What capture stored in their personal space, newest first, a page at a time.
  server.get("/api/lark/my-capture/kept", async (req) => kept(app, who(req), q(z.object({
    kind: z.enum(KEPT_KINDS).optional(), q: z.string().trim().max(200).optional(), label: z.string().trim().max(40).optional(), since: z.string().max(40).optional(), until: z.string().max(40).optional(),
    after: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).default(30),
  }), req.query)));
  // Why something was not kept, newest first: the chat or message and the rule, never what it said.
  server.get("/api/lark/my-capture/not-kept", async (req) => {
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().max(40).optional() }), req.query);
    return { rows: notKept(app, who(req), "lark", o) };
  });
}
