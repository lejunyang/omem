import { one } from "../../core/db.ts";
import { json } from "../../core/util.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { AGENTS } from "../../kernel/identity/routes/rule.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "listen-coach": true; "listen-triage": true }
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "listen-coach": true; "listen-triage": true; "problem-follow": true }
}

const rules = {
  "GET /api/listen": "self",
  "GET /api/listen/chats": "self",
  "GET /api/listen/shared-lines": "self",
  "GET /api/listen/:id": "self",
  "POST /api/listen": "self",
  "PUT /api/listen/:id": "self",
  "DELETE /api/listen/:id": "self",
  "GET /api/members/:id/listen": "owner",
  "POST /api/listen/:id/coach": AGENTS,
  "POST /api/listen/:id/learn": AGENTS,
  "GET /api/lark/chats/:id/detail": AGENTS,
  "POST /api/items/:id/listen": AGENTS,
  "PUT /api/cases/:id": "self",
} as const;

export const intakeModule: ModuleManifest = {
  id: "intake",
  label: "关注",
  description: "群聊关注、关注旁听、问题回查和回复经验；关闭不影响材料导入和指标",
  adopts: { roles: ["listen-coach", "listen-triage"], runKinds: ["listen-coach", "listen-triage", "problem-follow"] },
  roles: [
    { name: "listen-coach", file: new URL("./roles/listen-coach.md", import.meta.url), group: "improve" },
    { name: "listen-triage", file: new URL("./roles/listen-triage.md", import.meta.url), group: "chat" },
  ],
  runKinds: {
    "listen-coach": async ctx => (await import("./listen-coach.ts")).runListenCoach(ctx),
    "listen-triage": async ctx => (await import("./listen-triage.ts")).runListenTriage(ctx),
    "problem-follow": async ctx => (await import("./listen-problems.ts")).runProblemFollow(ctx),
  },
  runInputKeys: ["intakeWatch", "listen", "listenMeeting", "listenAssist"],
  ownsLegacyRun(app, row, input) {
    // 老版本的补妙记任务没有标记。人工提问、独立规则、仅与某会议同 lane 均不足以证明它属于关注。
    const id = input.meetingId;
    if (row.kind !== "agent" || typeof id !== "string" || row.lane !== `meeting:${id}` || input.silent !== true
        || input.rule || typeof input.task !== "string" || !input.task.startsWith("会后补到了妙记。读材料 ")) return false;
    const meeting = one<{ plan: string | null; source_id: string | null }>(app.db,
      "select plan, source_id from lark_meetings where meeting_id = ? and status = 'ended'", id);
    const plan = json<{ contextId?: string; spec?: string } | null>(meeting?.plan ?? null, null);
    if (!plan?.contextId || plan.spec !== input.spec || !meeting?.source_id ||
        !input.task.startsWith(`会后补到了妙记。读材料 ${meeting.source_id} 的“妙记”一节，结合会中记录，只整理补到的决定、待办和待定问题。\n\n`)) return false;
    // 按已入队且不可变的会后总结交叉验证，不只看可变的当前 plan。
    const prior = one<{ input: string }>(app.db, `select input from runs where lane = ? and kind = 'agent'
      and input like '%"listenMeeting":{%' order by created_at desc, id desc limit 1`, row.lane);
    const final = json<{ listenMeeting?: { meetingId?: string; contextId?: string; final?: boolean } }>(prior?.input, {}).listenMeeting;
    return final?.final === true && final.meetingId === id && final.contextId === plan.contextId;
  },
  askHandlers: ["listen-meeting", "watch-brief", "watch-draft", "watch-promote"],
  // Implementations still register in server.ts: listen-http imports other loops. The ACL and off gate are here.
  routes: { rules, legacy: Object.keys(rules), register() {} },
};
