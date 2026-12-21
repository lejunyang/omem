import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

declare module "../../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "queries-preview": true }
}

export const queriesModule: ModuleManifest = {
  id: "queries", label: "共享查询", description: "用已验证的浏览器登录执行指定的只读查询，按成员和群限定用途",
  toolGroups: [{ id: "queries", capability: "ask.send", label: "本次提问可用的共享查询", doc: "remote", tools: ["shared_query"] }],
  askHandlers: ["queries-once"],
  runKinds: { "queries-preview": async ctx => (await import("./preview.ts")).runPreview(ctx) },
  routes: {
    rules: {
      "GET /api/queries/list": "self",
      "GET /api/queries/recordings/:id": "owner",
      "POST /api/queries/preview": "owner",
      "POST /api/queries/create": "owner",
      "POST /api/queries/:id/grants": "owner",
      "DELETE /api/queries/:id": "owner",
    },
    async register(server, app, who) {
      (await import("./http.ts")).registerQueries(server, app, who);
    },
  },
};
