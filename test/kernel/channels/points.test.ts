import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { createUser } from "../../../src/core/users.ts";
import { commandMountHandlers, loginTroubleHandlers } from "../../../src/kernel/agent/commands/channel-points.ts";
import { captureRoutingOf, citationPositionHandlers, guestPolicyHandlers, runFeedbackHandlers } from "../../../src/kernel/channels/points.ts";
import { sourceImporters } from "../../../src/context/sources/importers.ts";
import { extend, registeredExtensions } from "../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import * as cliPath from "../../../src/adapters/channels/lark/lark-cli-path.ts";
import * as cli from "../../../src/adapters/channels/lark/lark-cli.ts";
import * as feedback from "../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import * as guests from "../../../src/adapters/channels/lark/bot/lark-guest.ts";
import * as docs from "../../../src/adapters/channels/lark/docs/lark-docs.ts";
import * as messages from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { testApp, testHome } from "../../helpers.ts";

const points = [
  ["commandMounts", commandMountHandlers], ["loginTroubles", loginTroubleHandlers],
  ["runFeedback", runFeedbackHandlers], ["citationPositions", citationPositionHandlers],
  ["guestPolicy", guestPolicyHandlers], ["sourceImporters", sourceImporters],
] as const;

describe("渠道扩展点的加载与开关", () => {
  afterEach(() => syncModules({ modules: { disabled: [] } }));

  it("按渠道查找采集落点处理者，缺少处理者或所属模块关闭时返回 null", () => {
    const app = testApp();
    const channel = "capture-test";
    const routing = { channel, defaultSpace: vi.fn((_app: App, userId: string) => `project-${userId}`) };
    try {
      expect(captureRoutingOf(channel)).toBeNull();
      extend("lark", "captureRouting", routing);
      expect(captureRoutingOf("other-capture")).toBeNull();
      expect(captureRoutingOf(channel)).toBe(routing);
      expect(captureRoutingOf(channel)?.defaultSpace(app, "member-a")).toBe("project-member-a");
      expect(routing.defaultSpace).toHaveBeenCalledExactlyOnceWith(app, "member-a");
      syncModules({ modules: { disabled: ["lark"] } });
      expect(captureRoutingOf(channel)).toBeNull();
      syncModules({});
      expect(captureRoutingOf(channel)).toBe(routing);
    } finally { app.db.close(); }
  });

  it.each(points)("%s 在关闭时为空，重新打开后恢复同一个处理者", (point, handlers) => {
    // 从关闭的配置打开真实 App，加载模块代码但不启动服务或渠道客户端。
    const app = testApp(testHome({ modules: { disabled: ["lark"] } }));
    try {
      expect(handlers()).toEqual([]);
      expect(registeredExtensions(point).map((entry) => entry.module)).toEqual(["lark"]);
      syncModules({ modules: { disabled: [] } });
      const opened = handlers();
      expect(opened).toHaveLength(1);
      syncModules({ modules: { disabled: ["lark"] } });
      expect(handlers()).toEqual([]);
      syncModules({ modules: { disabled: [] } });
      expect(handlers()).toEqual(opened);
      expect(handlers()[0]).toBe(opened[0]);
    } finally { app.db.close(); }
  });

  it.each([
    "src/kernel/agent/commands/channel-points.ts", "src/kernel/channels/points.ts", "src/context/sources/importers.ts",
    "src/adapters/channels/lark/hooks/commands.ts", "src/adapters/channels/lark/hooks/kernel.ts",
    "src/adapters/channels/lark/hooks/context.ts", "src/adapters/channels/lark/hooks/sessions.ts",
  ])("%s 能单独作为原生 ESM 入口加载", (entry) => {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify("./" + entry)}); console.log('loaded')`],
      { encoding: "utf8", windowsHide: true }).trim()).toBe("loaded");
  });
});

describe("飞书处理者调用既有实现", () => {
  let app: App;
  beforeEach(() => { app = testApp(); });
  afterEach(() => {
    vi.restoreAllMocks();
    app.db.close();
    syncModules({ modules: { disabled: [] } });
  });

  it("commandMounts 原样返回 larkCliInstallation 的安装路径和错误", () => {
    const installed = { root: "package", binary: "package/bin/lark-cli", script: "package/scripts/run.js" };
    const installation = vi.spyOn(cliPath, "larkCliInstallation").mockReturnValue(installed);
    const handler = commandMountHandlers()[0];
    expect(handler.command).toBe("lark-cli");
    expect(handler.installation()).toBe(installed);
    expect(installation).toHaveBeenCalledExactlyOnceWith();
    installation.mockImplementationOnce(() => { throw new Error("未安装"); });
    expect(() => handler.installation()).toThrow("未安装");
  });

  it("loginTroubles 只为明确传入的本机账号调用 ownerLoginGone", () => {
    const gone = vi.spyOn(cli, "ownerLoginGone").mockReturnValue("已发授权链接");
    const handler = loginTroubleHandlers()[0];
    expect(handler.command).toBe("lark-cli");
    expect(handler.loginGone(app, "owner")).toBe("已发授权链接");
    expect(gone).toHaveBeenCalledExactlyOnceWith();
    const member = createUser(app, { id: "member-a", name: "小王" });
    expect(() => handler.loginGone(app, member.id)).toThrow("只有这台机器的主人能操作");
    expect(gone).toHaveBeenCalledTimes(1);
    gone.mockReturnValueOnce(undefined);
    expect(handler.loginGone(app, "owner")).toBeUndefined();
  });

  it("runFeedback 的五个方法保留原始参数、统计范围和结果", () => {
    const reaction = { emoji: "LIKE", polarity: "positive", actor_kind: "member", at: "2026-12-01T00:00:00Z", message_id: "message-a" } as const;
    const rows = [reaction];
    const ofRun = vi.spyOn(feedback, "runReactions").mockReturnValue(rows);
    const text = vi.spyOn(feedback, "runReactionsText").mockReturnValue("其他用户 LIKE（正面）");
    const counts = { positive: 1, negative: 0, ack: 0, neutral: 0 };
    const total = { key: "全部", owner: counts, others: counts, guests: counts };
    const statsResult = { days: 7, since: "2026-12-01T00:00:00Z", total, byProfile: [total], byModel: [], lastReactionAt: null, botMessages: 2 };
    const stats = vi.spyOn(feedback, "feedbackStats").mockReturnValue(statsResult);
    const negatives: ReturnType<typeof feedback.negativeReactions> = [{ messageId: "message-b", runId: "run-a", emoji: "DISLIKE", actorKind: "owner", at: reaction.at, conversationId: null, answer: "示例答复" }];
    const negative = vi.spyOn(feedback, "negativeReactions").mockReturnValue(negatives);
    const positive = vi.spyOn(feedback, "positiveReactionCount").mockReturnValue(3);
    const handler = runFeedbackHandlers()[0];
    expect(handler.channel).toBe("lark");
    expect(handler.ofRun(app, "run-a")).toBe(rows);
    expect(handler.textOfRun(app, "run-a")).toBe("其他用户 LIKE（正面）");
    const viewer = { userId: "member-a", spaces: ["project-a"], ownUnscoped: false };
    expect(handler.stats(app, 7, viewer)).toBe(statsResult);
    expect(handler.negative(app, "owner", reaction.at, 5)).toBe(negatives);
    expect(handler.positiveCount(app, "owner", reaction.at)).toBe(3);
    expect(ofRun).toHaveBeenCalledExactlyOnceWith(app, "run-a");
    expect(text).toHaveBeenCalledExactlyOnceWith(app, "run-a");
    expect(stats).toHaveBeenCalledExactlyOnceWith(app, 7, viewer);
    expect(negative).toHaveBeenCalledExactlyOnceWith(app, reaction.at, 5);
    expect(positive).toHaveBeenCalledExactlyOnceWith(app, reaction.at);
    const member = createUser(app, { id: "member-a", name: "小王" });
    expect(() => handler.negative(app, member.id, reaction.at, 5)).toThrow("只有这台机器的主人能操作");
    expect(() => handler.positiveCount(app, member.id, reaction.at)).toThrow("只有这台机器的主人能操作");
    expect(negative).toHaveBeenCalledTimes(1);
    expect(positive).toHaveBeenCalledTimes(1);
  });

  it.each(["messages", "items"])("citationPositions 用指定身份读 %s，并用 positionOf 解析位置", async (key) => {
    const member = createUser(app, { id: "reader-a", name: "小林" });
    const input = [
      { message_id: "message-a", message_position: "0" }, { message_id: "message-b", message_position: 7 },
      { message_id: "message-c", message_position: "" }, { message_id: "message-d", message_position: -1 },
    ];
    let reader: string | undefined;
    const read = vi.spyOn(cli, "larkCli").mockImplementation(async () => {
      reader = cli.larkActor.getStore()?.userId;
      return { data: { [key]: input } };
    });
    const position = vi.spyOn(messages, "positionOf");
    const handler = citationPositionHandlers()[0];
    expect(handler.channel).toBe("lark");
    expect(await handler.fetch(app, member.id, ["message-a", "message-b"])).toEqual([
      { messageId: "message-a", position: 0 }, { messageId: "message-b", position: 7 },
    ]);
    expect(read).toHaveBeenCalledExactlyOnceWith(["im", "+messages-mget", "--message-ids", "message-a,message-b", "--no-reactions", "--as", "user", "--format", "json"], 15_000);
    expect(reader).toBe(member.id);
    expect(position).toHaveBeenCalledTimes(input.length);
    input.forEach((message, index) => expect(position).toHaveBeenNthCalledWith(index + 1, message));
    expect(cli.larkActor.getStore()).toBeUndefined();
  });

  it("guestPolicy 的四个方法分别调用原来的空间和提问判定函数", () => {
    const spaces = ["project-a"];
    const read = vi.spyOn(guests, "guestSpaces").mockReturnValue(spaces);
    const empty = vi.spyOn(guests, "emptyGuestSpace").mockReturnValue("guest");
    const take = vi.spyOn(guests, "takeSituationGuestAsk").mockReturnValue(false);
    const answers = vi.spyOn(guests, "answersHumanGroupAsk").mockReturnValue(true);
    const handler = guestPolicyHandlers()[0];
    expect(handler.channel).toBe("lark");
    expect(handler.spaces(app, "project-a")).toBe(spaces);
    expect(handler.emptySpace(app)).toBe("guest");
    expect(handler.takeAsk(app, "sender-a", "message-a")).toBe(false);
    expect(handler.answersGroupAsk(app, null)).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith(app, "project-a");
    expect(empty).toHaveBeenCalledExactlyOnceWith(app);
    expect(take).toHaveBeenCalledExactlyOnceWith(app, "sender-a", "message-a");
    expect(answers).toHaveBeenCalledExactlyOnceWith(app, null);
  });

  it("sourceImporters 匹配现有网址范围，并以指定用户调用 importLarkDocument", async () => {
    const member = createUser(app, { id: "reader-a", name: "小林" });
    const result = { id: "source-a", status: "created", related: ["source-b"], missing: [] } as const;
    let reader: string | undefined;
    const imported = vi.spyOn(docs, "importLarkDocument").mockImplementation(async () => {
      reader = cli.larkActor.getStore()?.userId;
      return { ...result, related: [...result.related], missing: [] };
    });
    const handler = sourceImporters()[0];
    for (const host of ["tenant.feishu.cn", "tenant.larksuite.com", "tenant.larkoffice.com"]) expect(handler.match(`https://${host}/docx/example`)).toBe(true);
    expect(handler.match("https://example.com/article")).toBe(false);
    const skip = vi.fn(async () => "按设置跳过");
    const opts = { userId: member.id, depth: 0, archive: true, skip };
    const url = "https://tenant.larkoffice.com/docx/example";
    expect(await handler.import(app, "project-a", url, opts)).toEqual(result);
    expect(imported).toHaveBeenCalledExactlyOnceWith(app, "project-a", url, { depth: 0, archive: true, skip });
    expect(reader).toBe(member.id);
    expect(cli.larkActor.getStore()).toBeUndefined();
    imported.mockRejectedValueOnce(new Error("文档不可读"));
    await expect(handler.import(app, "project-a", url, opts)).rejects.toThrow("文档不可读");
  });
});
