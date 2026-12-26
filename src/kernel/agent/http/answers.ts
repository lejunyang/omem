import { dbRead } from "../../../core/db.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../http/request.ts";
import { answerPreference, saveAnswerPreference } from "../answer/choose.ts";
import { decisionReady } from "../../asks/decision.ts";
import { listOutputs, tryCheck } from "../answer/check/outputs.ts";
import { answerHistory, answerKinds, DEFAULT_TEMPLATE, deleteAnswer, draftAnswer, listAnswers, readAnswer, saveAnswer } from "../answer/files.ts";

/**
 * 回答方式（docs/v2/kernel/answer-style.md 第 5 节）：两张清单登录就能看（各处下拉要用），改内容要能管 Agent；
 * 自己属于哪种各人自己选。群里有哪几种人的接口和群的其他设置在一起（adapters/channels/lark/http/capture.ts）。
 */
export function registerAnswerRoutes(server: FastifyInstance, app: App) {
  const at = z.object({ kind: z.enum(answerKinds), id: z.string() });
  server.get("/api/answers", async () => ({
    audiences: listAnswers(app, "audiences"), templates: listAnswers(app, "templates"), defaultAudience: app.config.answers.defaultAudience, defaultTemplate: DEFAULT_TEMPLATE,
  }));
  // 输出检查（docs/v2/kernel/output-check.md）：有哪些途径（`judge` 为假是没有决策模型，什么都查不了），和拿一段文字试一份还没存的模板或“给谁看”。
  server.get("/api/answers/outputs", async () => ({ outputs: listOutputs(app), judge: await decisionReady(app) }));
  server.post("/api/answers/check", async req => {
    const draft = z.record(z.string(), z.unknown()).optional();
    const { text, template, audience, request } = q(z.strictObject({ text: z.string().trim().min(1).max(20_000), template: draft, audience: draft, request: z.string().trim().max(1200).default("") })
      .refine(b => b.template || b.audience, "template 和 audience 至少给一份"), req.body);
    return tryCheck(app, text, template && draftAnswer("templates", template), audience && draftAnswer("audiences", audience), request);
  });
  server.get("/api/answers/:kind/:id", async req => { const { kind, id } = q(at, req.params); return readAnswer(app, kind, id); });
  server.put("/api/answers/:kind/:id", async req => {
    const { kind, id } = q(at, req.params);
    return saveAnswer(app, kind, id, q(z.record(z.string(), z.unknown()), req.body));
  });
  server.delete("/api/answers/:kind/:id", async req => { const { kind, id } = q(at, req.params); return deleteAnswer(app, kind, id); });
  server.get("/api/answers/:kind/:id/history", async req => { const { kind, id } = q(at, req.params); return { history: answerHistory(app, kind, id) }; });

  server.get("/api/me/answers", async req => dbRead(async () => answerPreference(app, who(req))));
  server.put("/api/me/answers", async req => saveAnswerPreference(app, who(req),
    q(z.strictObject({ audience: z.string().max(48).nullish(), extra: z.string().trim().max(500).optional() }), req.body)));
}
