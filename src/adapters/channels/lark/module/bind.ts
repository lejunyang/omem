// The implementations behind the lark manifest's run kinds, schedules and start (module/data.ts, start.ts, bound.ts).
// Loaded with the module's tools (tools/index.ts, through src/app/module-code.ts): wherever a data directory is opened.
import type { App } from "../../../../core/app.ts";
import { larkConfig } from "./config.ts";
import { personalContextSpaces } from "../../../../kernel/identity/context-ownership.ts";
import { hostAccount, requireHostJob } from "../../../../kernel/identity/space-jobs.ts";
import { recordIncident } from "../../../../kernel/base/diagnostics/incidents.ts";
import { createRun, type RunContext } from "../../../../kernel/agent/run/runs.ts";
import { agent, quietOf } from "../../../../kernel/agent/jobs/role.ts";
import { consumerActive } from "../../../../kernel/modules/context-state.ts";
import { backupOnly } from "../../../../kernel/base/node-mode.ts";
import { mark } from "../../../../kernel/base/diagnostics/loop-monitor.ts";
import { bound, LARK_BOT_SETTLED } from "./bound.ts";

/** The weekly screening of Feishu groups worth watching, by the direction the owner set. */
export async function curateRun(ctx: RunContext) {
  if (!consumerActive("curate")) return { quiet: true, summary: "飞书群筛选未启用" };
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
    if (!consumerActive("curate")) return;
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

/**
 * The module's start (start.ts): what src/main.ts used to do for Feishu, in the same order and under the same
 * conditions. Old cards are rebound before the bot connects, so no click reaches a card half rebound.
 * Returns what to stop at shutdown: the timers, and the main bot once it is connected.
 */

export async function startLark({ app, background }: { app: App; background: boolean }): Promise<() => void> {
  const timers: NodeJS.Timeout[] = [];
  let bot: { stop(): void } | undefined;
  const stop = () => { for (const t of timers) clearInterval(t); bot?.stop(); };
  // The Feishu channel of 有人找你 (runs queued before a restart find it registered).
  await import("../messages/lark-mentions.ts");
  (await import("../docs/lark-docs.ts")).migrateMissingDocReaders(app);
  // A backup-only instance (kernel/base/node-mode.ts) keeps no channels.
  if (!background || backupOnly(app)) {
    app.events.emit(LARK_BOT_SETTLED);
    return stop;
  }
  const every = (ms: number, tick: () => void) => { const t = setInterval(tick, ms); t.unref(); timers.push(t); };
  // The owner's commands in one-to-one chats (lark.commands; nothing happens while it is off).
  every(60_000, () => {
    if (larkConfig(app).commands.enabled)
      import("../bot/lark-commands.ts").then((m) => m.pollOwnerCommands(app)).catch((e) => console.warn("[omem] 读取私聊指令失败：", e.message));
  });
  // Documents rules watch that the bot cannot subscribe to: checked on the rule's schedule instead.
  every(60_000, () => {
    import("../docs/lark-doc-events.ts").then((m) => m.pollRuleDocs(app)).catch((e) => console.warn("[omem] 定时检查规则盯的文档失败：", e.message));
  });
  // The owner's meetings, for meeting rules and 「关注」 (nothing runs while neither wants them).
  every(15_000, () => {
    mark("定时：会议");
    import("../lark-meetings.ts").then((m) => m.tickMeetings(app)).catch((e) => console.warn("[omem] 跟进会议失败：", e.message));
  });
  import("../messages/lark-messages.ts")
    .then((m) => m.cleanUpLarkIds(app))
    .catch((e) => console.warn("[omem] 整理飞书聊天里的 id 失败：", e.message));
  // Long jobs interrupted by a restart carry on (runs are re-queued by the worker itself).
  import("../docs/lark-docs.ts")
    .then((m) => m.resumeRefresh(app))
    .catch((e) => console.warn("[omem] 继续重新读取飞书文档失败：", e.message));
  // Long chats captured whole over months are put aside as history, so new messages stop rewriting
  // them (messages/lark-chat-roll.ts): a few minutes after start, a few chats at a time, once.
  import("../messages/lark-chat-roll.ts")
    .then((m) => m.startChatRollMigration(app))
    .catch((e) => console.warn("[omem] 安排拆分大群聊材料失败：", e.message));
  import("../docs/lark-wiki.ts")
    .then((m) => m.resumeCrawls(app))
    .catch((e) => console.warn("[omem] 继续爬取飞书知识库失败：", e.message));
  // Knowledge bases: pages that failed before reasons were kept get their rows (once per crawl), and
  // with `readMode: steady` a few docs are read every few minutes (nothing happens in nightly mode).
  import("../docs/lark-knowledge.ts")
    .then((m) => {
      const n = m.backfillFailures(app);
      if (n) console.log(`[omem] 飞书知识库：补记了 ${n} 个之前没读到的页面，可以在知识库页重试`);
    })
    .catch((e) => console.warn("[omem] 补记知识库没读到的页面失败：", e.message));
  every(60_000, () => {
    if (larkConfig(app).knowledge?.readMode !== "steady") return;
    import("../docs/lark-knowledge.ts").then((m) => m.tickKnowledgePace(app)).catch((e) => console.warn("[omem] 持续读飞书知识库失败：", e.message));
  });
  // The owner's lark-cli login gone (expired, dropped): a link to log in again, not only failures in the log.
  (await import("../identity/lark-auth.ts")).watchOwnerLogin(app);
  // Members read the owner by name (users.ts nameForOthers): the Feishu login's name when none was set in omem.
  if (larkConfig(app).enabled) {
    const { noteOwnerLarkName } = await import("../../../../core/users.ts");
    void (await import("../identity/lark-auth.ts")).cliUser().then((u) => noteOwnerLarkName(app, u?.name), () => {});
    const { startLarkBot } = await import("../bot/lark-bot.ts");
    (await import("../cards/legacy-cards.ts")).migrateLegacyCards(app);
    startLarkBot(app)
      .then((b) => { bot = b; }, (e) => console.warn("[omem] 飞书机器人启动失败：", e.message))
      // src/main.ts waits for this to close the Wiki question cards still open in the chat.
      .finally(() => app.events.emit(LARK_BOT_SETTLED));
    if (larkConfig(app).bots.some((b) => b.enabled)) {
      const { startLarkBots } = await import("../bot/lark-bots.ts");
      void startLarkBots(app);
    }
  } else app.events.emit(LARK_BOT_SETTLED);
  return stop;
}
