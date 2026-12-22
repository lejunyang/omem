import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../http/request.ts";
import { answerPreference, saveAnswerPreference } from "../answer/choose.ts";
import { answerHistory, answerKinds, DEFAULT_TEMPLATE, deleteAnswer, listAnswers, readAnswer, saveAnswer } from "../answer/files.ts";

/**
 * 回答方式（docs/v2/kernel/answer-style.md 第 5 节）：两张清单登录就能看（各处下拉要用），改内容要能管 Agent；
 * 自己属于哪种各人自己选。群里有哪几种人的接口和群的其他设置在一起（adapters/channels/lark/http/capture.ts）。
 */
export function registerAnswerRoutes(server: FastifyInstance, app: App) {
  const at = z.object({ kind: z.enum(answerKinds), id: z.string() });
  server.get("/api/answers", async () => ({
    audiences: listAnswers(app, "audiences"), templates: listAnswers(app, "templates"), defaultAudience: app.config.answers.defaultAudience, defaultTemplate: DEFAULT_TEMPLATE,
  }));
  server.get("/api/answers/:kind/:id", async req => { const { kind, id } = q(at, req.params); return readAnswer(app, kind, id); });
  server.put("/api/answers/:kind/:id", async req => {
    const { kind, id } = q(at, req.params);
    return saveAnswer(app, kind, id, q(z.record(z.string(), z.unknown()), req.body));
  });
  server.delete("/api/answers/:kind/:id", async req => { const { kind, id } = q(at, req.params); return deleteAnswer(app, kind, id); });
  server.get("/api/answers/:kind/:id/history", async req => { const { kind, id } = q(at, req.params); return { history: answerHistory(app, kind, id) }; });

  server.get("/api/me/answers", async req => answerPreference(app, who(req)));
  server.put("/api/me/answers", async req => saveAnswerPreference(app, who(req),
    q(z.strictObject({ audience: z.string().max(48).nullish(), extra: z.string().trim().max(500).optional() }), req.body)));
}
