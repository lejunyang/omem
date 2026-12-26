import { afterEach, expect, it } from "vitest";
import { currentBot, withBot } from "../../../src/adapters/channels/lark/bot-context.ts";
import { withDefaultChannels, withinChannel } from "../../../src/kernel/channels/points.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../helpers.ts";

afterEach(() => syncModules({ modules: { disabled: [] } }));

it("一轮对话按会话所属的机器人说话：主会话是主机器人，额外机器人的会话是它自己", async () => {
  const app = await testApp(await testHome());
  try {
    expect(withinChannel("lark", () => currentBot())).toBe("main");
    expect(withinChannel("lark:helper", () => currentBot())).toBe("helper");
    // 身份跟着整段异步工作走，不只是开头那一下。
    expect(await withinChannel("lark:helper", async () => { await Promise.resolve(); return currentBot(); })).toBe("helper");
    // 别的渠道没有这种身份：原样执行。
    expect(withBot("helper", () => withinChannel("web", () => currentBot()))).toBe("helper");
  } finally { app.db.close(); }
});

it("运行不跟着把它排进队的那个机器人说话：从额外机器人的事件里开始的运行回到主机器人", async () => {
  const app = await testApp(await testHome());
  try {
    expect(withBot("helper", () => withDefaultChannels(() => currentBot()))).toBe("main");
    expect(await withBot("helper", () => withDefaultChannels(async () => { await Promise.resolve(); return currentBot(); }))).toBe("main");
  } finally { app.db.close(); }
});

it("飞书模块关着时两个入口都原样执行，不抛异常", async () => {
  const app = await testApp(await testHome({ modules: { disabled: ["lark"] } }));
  try {
    expect(withinChannel("lark:helper", () => "ran")).toBe("ran");
    expect(withDefaultChannels(() => "ran")).toBe("ran");
  } finally { app.db.close(); }
});
