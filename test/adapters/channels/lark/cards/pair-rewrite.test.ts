import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setCotSdk } from "../../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { setLarkBotClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { one } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { saveAnswer } from "../../../../../src/kernel/agent/answer/files.ts";
import { releaseAll } from "../../../../../src/kernel/agent/session/sessions.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";
import { boot } from "../../../../../src/main.ts";
import { readyHome } from "../../../../helpers.ts";
import { fakeDecisions } from "../../../../kernel/agent/answer/check/fake-decisions.ts";

const home = mkdtempSync(join(tmpdir(), "omem-lark-rewrite-"));
writeFileSync(join(home, "config.json"), JSON.stringify({
  lark: { ownerOpenId: "ou_owner", appId: "cli_bot" },
  agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PAIR_HOME: home } }] },
  sessions: { mergeMs: 0, contentWaitMs: 0 }, pairing: { rewrite: { enabled: true } },
}));
const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
saveAnswer(app, "templates", "answer", { name: "问答", first: "结论", checks: [{ ask: "退款时间写对了吗", yes: "写对了", no: "写的是退款需三天" }], body: "第一句写结论。" });
fakeDecisions(app, (ask, material) => ask.includes("退款时间写对了吗") && material.includes("退款需三天"));
// 每条消息现在的样子：发出去的和改过的都落在这里。
const shown = new Map<string, { to?: string; content: string }>();
const calls: Record<string, (o: any) => Promise<unknown>> = {
  request: async o => o.url.includes("/bot/v3/info") ? { bot: { open_id: "ou_bot", app_name: "助手" } } : { code: 0, data: {} },
  "im.message.reply": async ({ path, data }) => {
    const id = `om_sent_${shown.size + 1}`;
    shown.set(id, { to: path.message_id, content: data.content });
    return { code: 0, data: { message_id: id } };
  },
  "im.message.patch": async ({ path, data }) => { shown.set(path.message_id, { ...shown.get(path.message_id), content: data.content }); return { code: 0 }; },
};
const client = (path: string): any => new Proxy(function () {}, {
  get: (_t, k) => typeof k !== "string" || k === "then" ? undefined : client(path ? `${path}.${k}` : k),
  apply: (_t, _this, args) => (calls[path] ?? (async () => ({ code: 0, data: {} })))(args[0]),
});
setCotSdk({ request: async () => ({ code: 0, data: { cot_id: "cot", message_id: "om_cot" } }) });
vi.spyOn(console, "info").mockImplementation(() => {});
const bot = await setupLarkBot(app, "main", client(""));
afterAll(async () => { setDecisionFetchForTests(null); vi.restoreAllMocks(); setCotSdk(null); setLarkBotClient("main", null); await releaseAll(); await server.close(); });

const say = async (id: string, key: string, how = "") => {
  await bot.message({ sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } }, message: {
    message_id: id, chat_id: "oc_private", chat_type: "p2p", message_type: "text", create_time: String(Date.now()),
    content: JSON.stringify({ text: `项目 A 退款要多久？ @pair ${key} @long ${how}` }), mentions: [] } });
  await bot.settled();
};
const card = (text: string) => vi.waitFor(() => {
  const found = [...shown].find(([, m]) => m.content.includes(text));
  expect(found).toBeDefined();
  return { id: found![0], ...found![1] };
}, { timeout: 15_000 });

it("原回答下面写明没过的是什么；新版引用它，两个按钮能点、能改选，别人点不了", async () => {
  await say("om_ask", "lark-both");
  const revised = await card("三天退款。"), original = await card("原回答：退款需三天");
  expect(original.content).toContain("触发了改写：“退款时间写对了吗”没做到");
  expect(revised.to).toBe(original.id);
  expect(revised.content).toContain("新版更好");
  expect(revised.content).toContain("原来的更好");
  expect(revised.content).not.toContain("触发了改写");

  const click = (action: string, open_id = "ou_owner") => handleCardAction(app, { operator: { open_id }, context: { open_message_id: revised.id }, action: { tag: "button", value: { action } } });
  const chosen = async () => (await one<{ preferred: string | null }>(app.db, "select preferred from output_checks where outcome = 'revised'"))!.preferred;
  await createUser(app, { id: "xiaolin", name: "小林" });
  await linkIdentity(app, "xiaolin", "lark", "ou_lin");
  expect((await click("original", "ou_lin")).toast).toEqual({ type: "error", content: "只有提问的人能选" });
  expect(await chosen()).toBeNull();
  const first = await click("original");
  expect(first.toast).toEqual({ type: "success", content: "记下了：原来的更好" });
  expect(JSON.stringify(first.card)).toContain("✓ 原来的更好");
  expect(JSON.stringify(first.card)).toContain("三天退款。");
  expect(await chosen()).toBe("original");
  expect(JSON.stringify((await click("revised")).card)).toContain("✓ 新版更好");
  expect(await chosen()).toBe("revised");
});

it("没改成：不另发，把原回答下面那行换掉", async () => {
  const before = shown.size;
  await say("om_same", "lark-same", "@restyle-same");
  const original = await card("没改成，用原回答");
  expect(original.content).toContain("原回答：退款需三天");
  expect(original.content).not.toContain("触发了改写");
  expect(shown.size).toBe(before + 1);
});
