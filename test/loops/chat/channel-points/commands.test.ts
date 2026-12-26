import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { chatSettings, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { chatWatch, chatModelCard } from "../../../../src/loops/chat/channel-points.ts";
import { contextsOfChat } from "../../../../src/loops/intake/listen.ts";
import { watchChat, unwatchChat } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { modelCard } from "../../../../src/adapters/channels/lark/bot/lark-model-card.ts";
import "../../../../src/adapters/channels/lark/hooks/chat.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); syncModules({ modules: { disabled: [] } }); });
afterEach(() => { vi.restoreAllMocks(); syncModules({ modules: { disabled: [] } }); app.db.close(); });
const inbound = { userId: "owner", channel: "lark", text: "", isGroup: true };
const thread = () => createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_project" });

it("watch 经对话扩展点传入原参数，保存结果与原入口相同", async () => {
  const t = await thread();
  const options = { spec: "assistant", on: "keyword" as const, pattern: "退款", reply: "draft" as const };
  await watchChat(app, "oc_expected", options);
  const watch = vi.spyOn(chatWatch("lark")!, "watch");
  expect(await runCommand(app, t, "/watch assistant keyword:退款 draft", inbound)).toBe("已设置：oc_project 的匹配 退款 的消息交给 assistant，回复方式 draft。");
  expect(watch).toHaveBeenCalledExactlyOnceWith(app, "oc_project", options);
  const pick = async (chatId: string) => (await contextsOfChat(app, chatId, "owner")).map(c => ({ spec: c.spec, knobs: c.knobs, kind: c.kind, status: c.status }));
  expect(await pick("oc_project")).toEqual(await pick("oc_expected"));
});

it("unwatch 经扩展点传入同一群，和原入口一样暂停关注", async () => {
  const t = await thread();
  const options = { spec: "assistant", on: "all" as const, reply: "draft" as const };
  await watchChat(app, "oc_project", options); await watchChat(app, "oc_expected", options);
  await unwatchChat(app, "oc_expected");
  const unwatch = vi.spyOn(chatWatch("lark")!, "unwatch");
  expect(await runCommand(app, t, "/watch off", inbound)).toBe("已取消 oc_project 的关注。");
  expect(unwatch).toHaveBeenCalledExactlyOnceWith(app, "oc_project");
  expect((await contextsOfChat(app, "oc_project", "owner")).map(c => c.status)).toEqual((await contextsOfChat(app, "oc_expected", "owner")).map(c => c.status));
});

it("model 卡面经过扩展点，和未改动的原卡输出逐字段相同", async () => {
  app.config.agents.profiles = [{ id: "sample", transport: "acp", command: "sample", args: [], env: {}, idleTimeoutMs: 60000, model: "model-a" }];
  app.config.agents.default = "sample";
  await run(app.db, "insert into kv(key,value) values(?,?)", "probe:sample", JSON.stringify({ models: ["model-a", "model-b"], efforts: ["low", "high"] }));
  const t = await thread();
  const expected = await modelCard(app, t.id);
  const card = vi.spyOn(chatModelCard("lark")!, "modelCard");
  expect(await runCommand(app, t, "/model", inbound)).toBe(JSON.stringify({ __omem_card: expected }));
  expect(card).toHaveBeenCalledExactlyOnceWith(app, t.id);
});

it("模块关闭时 model 与非飞书渠道同样退回文本，watch 保留命令回执且不调用处理者", async () => {
  const t = await thread();
  const expected = await runCommand(app, t, "/model", { ...inbound, channel: "web" });
  const watch = vi.spyOn(chatWatch("lark")!, "watch");
  const unwatch = vi.spyOn(chatWatch("lark")!, "unwatch");
  syncModules({ modules: { disabled: ["lark"] } });
  expect(chatModelCard("lark")).toBeUndefined(); expect(chatWatch("lark")).toBeUndefined();
  expect(await runCommand(app, t, "/model", inbound)).toEqual(expected);
  expect(await runCommand(app, t, "/watch assistant", inbound)).toBe("已设置：oc_project 的新消息交给 assistant，回复方式 draft。");
  expect(await runCommand(app, t, "/watch off", inbound)).toBe("已取消 oc_project 的关注。");
  expect(watch).not.toHaveBeenCalled(); expect(unwatch).not.toHaveBeenCalled();
  syncModules({ modules: { disabled: [] } });
  expect(chatWatch("lark")).toBeTruthy(); expect(chatModelCard("lark")).toBeTruthy();
});

it("/idle 不带参数时保留当前设置，只有明确指定 0 才关闭", async () => {
  const t = await thread();
  await runCommand(app, t, "/idle 6", inbound);
  expect(await runCommand(app, t, "/idle", inbound)).toContain("当前：6 小时");
  expect((await chatSettings(app, t.channel, t.key!)).idleHours).toBe(6);
  await runCommand(app, t, "/idle 0", inbound);
  expect((await chatSettings(app, t.channel, t.key!)).idleHours).toBe(0);
});
