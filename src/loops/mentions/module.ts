import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "mention-triage": true }
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { mention: true }
}

export const mentionsModule: ModuleManifest = {
  id: "mentions",
  label: "有人找你",
  description: "分诊找本人的消息，调查并拟回复",
  modelTasks: () => [
    { id: "triage", label: "有人找你分诊", lane: "P1", onNoJudge: "run" },
    { id: "triage-replay", label: "有人找你分诊回放", lane: "P3" },
    { id: "progress", label: "直接答复判断", lane: "P1", onNoJudge: "run" },
    { id: "handler", label: "选择接手人", lane: "P1", onNoJudge: "run" },
    { id: "reminder-point", label: "提醒补要点", lane: "P1" },
  ],
  consumers,
  adopts: { roles: ["mention-triage"], runKinds: ["mention"] },
  roles: [{ name: "mention-triage", file: new URL("./roles/mention-triage.md", import.meta.url), group: "chat" }],
  runKinds: { async mention(ctx) { return (await import("./mentions.ts")).runMention(ctx); } },
  toolGroups: [{ id: "mentions", label: "有人找你的回复与结果", capability: "owner", doc: "owner", tools: ["reply_to_asker", "mention_result"] }],
  toolMarks: { handIn: ["reply_to_asker", "mention_result"] },
  runInputKeys: ["mention", "mentionLook"],
  askHandlers: ["mention-decide", "mention-reply", "mention-reply-rest", "reply-promote"],
  routes: {
    legacy: ["GET /api/mentions"],
    rules: {
      "GET /api/mentions": { cap: "settings.assistant.view", at: "global" },
      "POST /api/mentions/reply-rest/end": "self",
      "GET /api/mentions/mine": "self",
      "PUT /api/mentions/mine": "self",
    },
    async register(server, app, who) {
      (await import("./http.ts")).registerMentionRoutes(server, app, who);
    },
  },
};
