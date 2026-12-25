import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { run } from "../../../../../src/core/db.ts";
import { cardImages, itemNotificationCard, notificationCard } from "../../../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { withBot } from "../../../../../src/adapters/channels/lark/bot-context.ts";
import { setLarkBotClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { upsertItem } from "../../../../../src/context/items/store.ts";
import { upsertSource } from "../../../../../src/context/sources/store.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { attachBytes } from "../../../../../src/kernel/agent/run/artifacts.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import type { Notification } from "../../../../../src/kernel/asks/notify.ts";

const at = "2030-01-02T03:04:05Z";
const base: Notification = { id: "n_example", at, title: "项目 A 进展", body: "接口已经核对。", link: null, readAt: null, userId: "owner" };
const screenshot = { key: "img_example", alt: "导出结果" };
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setLarkBotClient("main", null);
  setLarkBotClient("project", null);
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.webUrl = "https://omem.example.com";
  return app;
}

// Recorded from the original card functions at c13919ae3c04032cfb161eaca8b0f265cf22336c.
it("日报保留恢复、保留、候选和复盘建议的完整卡面", async () => {
  const app = await setup();
  for (const [id, title] of [["i_closed", "恢复示例事项"], ["i_soon", "保留示例事项"], ["i_candidate", "候选示例事项"]]) {
    await run(app.db, "insert into items(id,space_id,kind,title,created_at,updated_at) values(?,'personal','todo',?,?,?)", id, title, at, at);
  }
  await run(app.db, "insert into replay_effects(id,replay_id,target_kind,target_id,effect,at) values(?,?,?,?,?,?)", "effect_example", "replay_example", "source", "example-target", "level", at);
  const digest = { closed: ["i_closed"], soon: ["i_soon"], candidates: ["i_candidate"], effects: ["effect_example"] };
  expect(await notificationCard(app, { ...base, title: "事项清点", digest })).toMatchSnapshot();
});

it("普通通知保留链接、截图、色彩和顺序", async () => {
  const app = await setup();
  const n = { ...base, tone: "warning" as const, link: "https://example.com/project" };
  expect(await notificationCard(app, n)).toMatchSnapshot("带链接");
  expect(await notificationCard(app, n, [screenshot, { key: "img_detail", alt: "" }])).toMatchSnapshot("带截图");
});

it("登录卡：有官方链接时按钮直接打开它；链接用不了时按钮改成重新获取", async () => {
  const app = await setup();
  const live = JSON.stringify(await notificationCard(app, { ...base, tone: "warning", link: "https://auth.example.com/device", linkText: "打开官方页面登录" }));
  expect(live).toContain("打开官方页面登录");
  expect(live).toContain("https://auth.example.com/device");
  const ended = JSON.stringify(await notificationCard(app, { ...base, tone: "warning", link: "#/account?login=sample%3Asso", loginKind: "sample:sso" }));
  expect(ended).toContain("获取登录链接");
  expect(ended).toContain("credential-login");
  expect(ended).not.toContain("#/account");
});

it("事项卡保留选项及已回答时的替换文案", async () => {
  const app = await setup();
  const n: Notification = {
    ...base, entity: "item", entityId: "i_example", need: "decide",
    ask: "要先核对哪一端？", did: "已经对照导出记录。", link: "https://example.com/plan",
    options: [{ label: "先看网页" }, { label: "先看接口" }],
  };
  expect(await itemNotificationCard(app, n, [screenshot])).toMatchSnapshot("待回答");
  expect(await itemNotificationCard(app, n, [screenshot], { by: "小王", said: "先看网页" })).toMatchSnapshot("已经回答");
});

it("流程进度保留正文折叠、截图和流程结尾", async () => {
  const app = await setup();
  const intro = "**接口核对**";
  const tail = "**流程**\n1. 核对接口：已完成\n\n**接下来**\n- 核对网页";
  const report = "查了导出记录。".repeat(130);
  const n: Notification = { ...base, entity: "item", entityId: "i_example", view: "flow", link: "#/items/i_example/flow" };
  const code = ["```text", "第一段", "", "第二段", "```"].join("\n");
  expect(await notificationCard(app, { ...n, body: [intro, code, report, tail].join("\n\n") }, [screenshot])).toMatchSnapshot("部分展开");
  expect(await notificationCard(app, { ...n, body: [intro, report, tail].join("\n\n") })).toMatchSnapshot("首段超长");
});

it("有人找你保留原消息与助手查到的入口", async () => {
  const app = await setup();
  const source = await upsertSource(app, { spaceId: "personal", kind: "web", uri: "https://example.com/message", title: "项目 A 消息", text: "上线日期定了吗？" });
  const mention = { channel: "lark", messageIds: ["om_example"], refs: [`src:${source.id}`], senderName: "小王" };
  await run(app.db, "insert into runs(id, kind, status, created_at, user_id, input) values(?,?,?,?,?,?)",
    "r_example", "agent", "done", at, "owner", JSON.stringify({ mention }));
  const card = await notificationCard(app, { ...base, title: "小王在项目 A 找你", runId: "r_example" }, [screenshot]);
  expect(JSON.stringify(card)).toContain("打开原消息");
  expect(card).toMatchSnapshot();
});

it("已暂停的长任务保留继续、结束及完整进度按钮", async () => {
  const app = await setup();
  const item = await upsertItem(app, undefined, { title: "核对导出结果" });
  const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner", title: item.title });
  await run(app.db, `insert into long_tasks(id,space_id,user_id,thread_id,item_id,goal,status,ai,brief,budget,notifications,created_at,updated_at)
    values(?,?,?,?,?,?,'paused','{}','{}','{}','{}',?,?)`, "lt_example", "personal", "owner", thread.id, item.id, item.title, at, at);
  const card = await notificationCard(app, { ...base, entity: "item", entityId: item.id, view: "long-task", link: "#/items/i_example" });
  expect(card).toMatchSnapshot();
});

it("截图使用发卡的机器人，按机器人缓存，上传失败只跳过该图", async () => {
  const app = await setup();
  const r = await createRun(app, { kind: "agent", title: "核对导出", spaceId: "personal", userId: "owner" });
  const attach = (name: string, data: string, caption?: string) => attachBytes(app, r.id, Buffer.from(data, "hex"), name, { source: "agent", by: "assistant", caption });
  const failed = await attach("failed.png", "89504e470d0a1a0a01");
  const kept = await attach("kept.png", "89504e470d0a1a0a02", "导出结果");
  const mainUpload = vi.fn(async () => ({ image_key: "img_main" }));
  const projectUpload = vi.fn(async () => ({ image_key: "img_project" })).mockRejectedValueOnce(new Error("上传失败"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  setLarkBotClient("main", { im: { image: { create: mainUpload } } });
  setLarkBotClient("project", { im: { image: { create: projectUpload } } });

  expect(await withBot("project", () => cardImages(app, { images: [failed.id, kept.id] }))).toEqual([{ key: "img_project", alt: "导出结果" }]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(`[omem] 通知卡片的截图 ${failed.id} 没传上飞书：上传失败`);
  expect(await withBot("project", () => cardImages(app, { images: [kept.id] }))).toEqual([{ key: "img_project", alt: "导出结果" }]);
  expect(await cardImages(app, { images: [kept.id] })).toEqual([{ key: "img_main", alt: "导出结果" }]);
  expect(projectUpload).toHaveBeenCalledTimes(2);
  expect(mainUpload).toHaveBeenCalledTimes(1);
});
