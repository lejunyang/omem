import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { AGENTS } from "../../kernel/identity/routes/rule.ts";
import { consumers, coreConsumerIds } from "./consumers.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "intake-meeting-check": true; "listen-coach": true; "listen-triage": true }
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "intake-meeting-check": true; "listen-coach": true; "listen-triage": true; "problem-follow": true }
}

const rules = {
  "GET /api/listen": "self",
  "GET /api/listen/chats": "self",
  "GET /api/listen/meeting-check/:source": "self",
  "POST /api/listen/meeting-check/:source": "self",
  "GET /api/listen/shared-lines": "self",
  "GET /api/listen/quiet": "owner",
  "PUT /api/listen/quiet/:id": "owner",
  "GET /api/listen/:id": "self",
  "POST /api/listen": "self",
  "PUT /api/listen/:id": "self",
  "DELETE /api/listen/:id": "self",
  "GET /api/members/:id/listen": "owner",
  "POST /api/listen/:id/coach": "self",
  "POST /api/listen/:id/learn": AGENTS,
  "GET /api/lark/chats/:id/detail": AGENTS,
  "POST /api/items/:id/listen": AGENTS,
  "PUT /api/cases/:id": "self",
} as const;

export const intakeModule: ModuleManifest = {
  id: "intake",
  label: "关注",
  description: "群聊关注、关注旁听、问题回查和回复经验；关闭不影响材料导入和指标",
  modelTasks: () => [
    { id: "watch", label: "关注的群有新消息要不要看", lane: "P1", onNoJudge: "run" },
    { id: "listen-triage:listen-triage", label: "联合分诊", lane: "P1", onNoJudge: "run" },
    { id: "listen-coach:listen-coach", label: "关注复盘", lane: "P3" },
    { id: "intake-meeting-check:intake-meeting-check", label: "参会成员查证", lane: "P1" },
    { id: "meeting-answer", label: "会议答复判断", lane: "P1", onNoJudge: "run" },
  ],
  consumers: consumers.filter(c => !coreConsumerIds.includes(c.id)),
  adopts: { roles: ["listen-coach", "listen-triage"], runKinds: ["listen-coach", "listen-triage", "problem-follow"] },
  roles: [
    { name: "intake-meeting-check", file: new URL("./roles/meeting-check.md", import.meta.url), group: "chat" },
    { name: "listen-coach", file: new URL("./roles/listen-coach.md", import.meta.url), group: "improve" },
    { name: "listen-triage", file: new URL("./roles/listen-triage.md", import.meta.url), group: "chat" },
  ],
  runKinds: {
    "intake-meeting-check": async ctx => (await import("./meetings/member.ts")).runMemberMeeting(ctx),
    "listen-coach": async ctx => (await import("./listen-coach.ts")).runListenCoach(ctx),
    "listen-triage": async ctx => (await import("./listen-triage.ts")).runListenTriage(ctx),
    "problem-follow": async ctx => (await import("./listen-problems.ts")).runProblemFollow(ctx),
  },
  runInputKeys: ["intakeWatch", "listen", "listenMeeting", "listenAssist"],
  askHandlers: ["listen-meeting", "watch-brief", "watch-draft", "watch-promote"],
  // Implementations still register in server.ts: listen-http imports other loops. The ACL and off gate are here.
  routes: { rules, legacy: Object.keys(rules), register() {} },
};
