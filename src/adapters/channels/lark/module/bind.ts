// The implementations behind the lark manifest's run kinds and schedules (module/data.ts, bound.ts).
// Loaded with the module's tools (tools/index.ts, through src/app/module-code.ts): wherever a data directory is opened.
import type { App } from "../../../../core/app.ts";
import { personalContextSpaces } from "../../../../kernel/identity/context-ownership.ts";
import { hostAccount, requireHostJob } from "../../../../kernel/identity/space-jobs.ts";
import { recordIncident } from "../../../../kernel/base/diagnostics/incidents.ts";
import { createRun, type RunContext } from "../../../../kernel/agent/run/runs.ts";
import { agent, quietOf } from "../../../../kernel/agent/jobs/role.ts";
import { bound } from "./bound.ts";

/** The weekly screening of Feishu groups worth watching, by the direction the owner set. */
export async function curateRun(ctx: RunContext) {
  const { userId, spaceId } = requireHostJob(ctx.app, ctx.run);
  const { direction } = ctx.run.input as { direction?: string };
  if (!direction?.trim()) return { quiet: true, summary: "还没有设置筛选方向" };
  const { previewUnsubscribed } = await import("../lark-personal.ts");
  const chats = await previewUnsubscribed(ctx.app);
  if (!chats.length) return { quiet: true, summary: "没有新的候选群" };
  const task = [
    `筛选方向：${direction}`,
    `还没订阅的群（最近三天的消息预览）：\n${chats.map((c) => `### ${c.name}（${c.chatId}）\n${c.preview.map((p) => `- ${p}`).join("\n") || "（最近没有消息）"}`).join("\n\n")}`,
  ].join("\n\n");
  const spaces = personalContextSpaces(ctx.app, userId);
  const r = await agent(ctx, "curator", spaceId, task, spaces, spaces);
  return quietOf(ctx, r.text);
}

const failed = (app: App, what: string) => (e: Error) => {
  recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e) });
  console.warn(what, e.message);
};

bound.schedules = {
  "lark-curate": (app, s) => {
    const { userId, spaceId } = hostAccount(app);
    return createRun(app, { kind: "curate", userId, spaceId, title: "筛选值得关注的飞书群", input: { direction: (s.config as { direction?: string }).direction } });
  },
  // Who can see what in Feishu, so members read their chats and documents filed elsewhere (auth/lark-readers-sync.ts).
  "lark-readers": (app) => void import("../auth/lark-readers-sync.ts").then((m) => m.syncLarkReaders(app)).catch(failed(app, "[omem] 同步飞书的阅读范围失败：")),
  "lark-poll": (app) => {
    import("../lark-personal.ts").then((m) => m.pollLark(app)).catch(failed(app, "[omem] 飞书消息采集失败："));
    // Then the people who connected their own Feishu (src/kernel/identity/connections/connections.ts), and connections nobody used lately kept alive.
    import("../lark-member-capture.ts").then((m) => m.pollMembers(app)).catch(failed(app, "[omem] 成员的飞书采集失败："));
    import("../../../../kernel/identity/connections/connections.ts").then((m) => m.renewConnections(app)).catch(failed(app, "[omem] 续期飞书连接失败："));
  },
  "lark-docs-watch": (app) => {
    // The bot subscribes to a batch of captured documents first: those get their changes by event.
    void (async () => {
      const { larkBotInfo } = await import("../messages/lark-send.ts");
      if (larkBotInfo("main")) await (await import("../docs/lark-doc-events.ts")).subscribeCapturedDocs(app).catch((e) => console.warn("[omem] 订阅飞书文档变化失败：", e.message));
      (await import("../docs/lark-docs.ts")).checkInBackground(app);
    })().catch((e) => console.warn("[omem] 检查飞书文档更新失败：", e.message));
  },
  // Feishu knowledge bases (docs/lark-knowledge.ts): weekly discovery, the nightly reading and digest.
  "lark-kb-discover": (app) => {
    import("../docs/lark-knowledge.ts")
      .then((m) => m.discoverKnowledgeBases(app, { scheduled: true }))
      .catch((e) => console.warn("[omem] 发现飞书知识库失败：", e.message));
  },
  "lark-kb-read": (app) => {
    import("../docs/lark-knowledge.ts")
      .then((m) => m.knowledgeNightly(app))
      .catch((e) => console.warn("[omem] 读飞书知识库失败：", e.message));
  },
};

