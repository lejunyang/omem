import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUser } from "../../../../../src/core/users.ts";
import * as points from "../../../../../src/kernel/agent/commands/channel-points.ts";
import { commandFailed, reportCommandTrouble } from "../../../../../src/kernel/agent/commands/command-trouble.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import type { ToolContext } from "../../../../../src/kernel/tools/context.ts";
import * as cli from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, ctx: ToolContext;
const args = ["im", "+chat-messages-list"];

beforeEach(async () => {
  app = await testApp();
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例" })).id;
  ctx = { app, userId: "owner", actor: "agent", role: "assistant", runId, commandHomeUser: "owner", spaceId: "personal", spaces: null,
    tools: new Set(["report_command_trouble"]) };
});

afterEach(() => {
  vi.restoreAllMocks(); syncModules({ modules: { disabled: [] } });
  app.db.close(); rmSync(app.home, { recursive: true, force: true });
});

async function report(kind: "no_login" | "expired" | "denied" = "expired") {
  await commandFailed(ctx, { command: "lark-cli", args, cwd: app.home, code: 1, output: "login expired" });
  return reportCommandTrouble(ctx, { command: "lark-cli", args, kind, why: "登录已过期" });
}

it("重登经命令名选择扩展点，原样返回本机账号的处理文字", async () => {
  const handler = points.loginTroubleHandlers().find(entry => entry.command === "lark-cli")!;
  const login = vi.spyOn(handler, "loginGone");
  const unrelated = vi.fn();
  vi.spyOn(points, "loginTroubleHandlers").mockReturnValue([{ command: "other-cli", loginGone: unrelated }, handler]);
  const gone = vi.spyOn(cli, "ownerLoginGone").mockResolvedValue("已发授权链接");
  expect(await report()).toBe("已按 lark-cli 登录过期处理：已发授权链接");
  expect(login).toHaveBeenCalledExactlyOnceWith(app, "owner");
  expect(gone).toHaveBeenCalledExactlyOnceWith();
  expect(unrelated).not.toHaveBeenCalled();
});

it("飞书未配置重登处理时，保留既有登录提示", async () => {
  const gone = vi.spyOn(cli, "ownerLoginGone").mockResolvedValue(undefined);
  expect(await report("no_login")).toBe("omem 管不了 lark-cli 的登录，没有替它发起登录；已记给本人（重新登录：lark-cli auth login，在运行 omem 的机器上做）。\n" +
    "不要自己发起登录；先把这次没做成的告诉对方。");
  expect(gone).toHaveBeenCalledExactlyOnceWith();
});

it("权限拒绝不判断本人的登录", async () => {
  const gone = vi.spyOn(cli, "ownerLoginGone");
  expect(await report("denied")).toContain("lark-cli 报没有权限。");
  expect(gone).not.toHaveBeenCalled();
});

it("成员自己的命令登录不触发本人重登", async () => {
  const member = await createUser(app, { id: "member-a", name: "小王" });
  const runId = (await createRun(app, { userId: member.id, kind: "ask", title: "示例" })).id;
  ctx = { ...ctx, runId, userId: member.id, commandHomeUser: member.id };
  const gone = vi.spyOn(cli, "ownerLoginGone");
  const login = vi.spyOn(points.loginTroubleHandlers().find(entry => entry.command === "lark-cli")!, "loginGone");
  expect(await report()).toContain("omem 管不了 lark-cli 的登录");
  expect(login).not.toHaveBeenCalled();
  expect(gone).not.toHaveBeenCalled();
});

it("成员发起的命令借本机账号登录，仍按持有人判断并返回原重登结果", async () => {
  const member = await createUser(app, { id: "member-a", name: "小王" });
  const runId = (await createRun(app, { userId: member.id, kind: "ask", title: "示例" })).id;
  ctx = { ...ctx, runId, userId: member.id, commandHomeUser: "owner" };
  const login = vi.spyOn(points.loginTroubleHandlers().find(entry => entry.command === "lark-cli")!, "loginGone");
  const gone = vi.spyOn(cli, "ownerLoginGone").mockResolvedValue("已发授权链接");
  expect(await report()).toBe("已按 lark-cli 登录过期处理：已发授权链接");
  expect(login).toHaveBeenCalledExactlyOnceWith(app, "owner");
  expect(gone).toHaveBeenCalledExactlyOnceWith();
});

it("模块关闭时不调用重登处理者，保留飞书未配置时的登录提示", async () => {
  const gone = vi.spyOn(cli, "ownerLoginGone").mockResolvedValue(undefined);
  const expected = await report();
  gone.mockClear().mockResolvedValue("已发授权链接");
  syncModules({ modules: { disabled: ["lark"] } });
  await expect(report()).resolves.toBe(expected);
  expect(gone).not.toHaveBeenCalled();
  syncModules({ modules: { disabled: [] } });
  expect(await report()).toBe("已按 lark-cli 登录过期处理：已发授权链接");
});
