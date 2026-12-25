import { seqMap } from "../../../../../src/core/seq.ts";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { all, run } from "../../../../../src/core/db.ts";
import { createApiToken, createUser, linkIdentity, updateUser } from "../../../../../src/core/users.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { boot } from "../../../../../src/main.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { testHome, testLarkConfig } from "../../../../helpers.ts";
import { fakeJudge } from "../../../../kernel/identity/capture/fake-judge.ts";

/** 一句话规则的接口：选模型、写明去向、存之前试（docs/v2/context/capture-privacy.md 3.3）。 */
const { app, server } = await boot(await testHome(), { port: 0, quiet: true, background: false });
app.config.timezone = "Asia/Shanghai";
const cfg = testLarkConfig(app);
Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
cfg.capture = { ...cfg.capture, mode: "subscribed", recentDocs: false };
for (const id of ["ann", "bob"]) await createUser(app, { id, name: id });
await linkIdentity(app, "ann", "lark", "ou_ann", { appId: "cli_omem" });
await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "ann", scopes: scopesFor("lark", ["messages", "messages-p2p"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
const tokens: Record<string, string> = Object.fromEntries(await seqMap(["ann", "bob", "owner"], async (id) => [id, await createApiToken(app, id, "测试")]));
let model: ReturnType<typeof fakeJudge>;
const minute = 60_000;
const said = (chat: string, id: string, text: string, ago: number) => ({ message_id: id, chat_id: chat, msg_type: "text", content: text, create_time: String(Date.now() - ago * minute), sender: { id: "ou_wang", name: "小王" } });

beforeEach(() => {
  model = fakeJudge(app, (t) => (t.includes("招聘") ? 0.9 : t.includes("岗") ? 0.6 : 0.1));
  setLarkCliForTests(async (args) => {
    if (args.includes("+chat-list")) return { data: { chats: args.includes("--exclude-muted") ? [] : [{ chat_id: "oc_a", name: "项目 A 群", chat_mode: "group" }, { chat_id: "oc_b", name: "小林", chat_mode: "p2p", p2p_target_type: "user" }] } };
    if (args.includes("+chat-messages-list")) {
      const chat = args[args.indexOf("--chat-id") + 1];
      return { data: { has_more: false, messages: chat === "oc_a" ? [said("oc_a", "om_3", "开始招聘了", 1), said("oc_a", "om_2", "岗位说明再看看", 2), said("oc_a", "om_1", "方案定了", 3)] : [said("oc_b", "om_9", "晚上吃什么", 1)] } };
    }
    return { data: { messages: [], items: [], results: [], has_more: false } };
  });
});
afterEach(async () => { model.stop(); await run(app.db, "delete from capture_rules"); await updateUser(app, "ann", { settings: { captureJudge: undefined } }); app.config.materials.judge = { use: "follow", provider: "", model: "" }; });
afterAll(async () => { setLarkCliForTests(null); await server.close(); });

async function call(who: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${app.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${tokens[who]}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
}
type View = { now: { key: string; label: string; goes: string[]; ready: boolean }; options: { key: string }[]; chosen: string | null; off: Record<string, string> };
const judge = async (who = "ann") => (await call(who, "GET", "/api/lark/my-capture")).body.judge as View;
const about = { field: "about", op: "equals", value: "聊到招聘的" };

it("默认跟随实例的决策模型，写明发到哪里；换了模型、主人改了设置，都跟着变", async () => {
  expect((await judge()).now).toMatchObject({ key: "follow", ready: true, goes: ["甲 · m-a（api.openai.com）"] });
  app.config.ai.decision.routes = { "capture-screen": ["小组"] };
  expect((await judge()).now.goes).toEqual(["乙 · m-b（judge.example.test）"]);
  delete app.config.ai.decision.routes;
  const picked = (await call("ann", "PUT", "/api/lark/my-capture/judge", { use: "b/m-b" })).body as View;
  expect(picked).toMatchObject({ chosen: "b/m-b", now: { key: "b/m-b", goes: ["乙 · m-b（judge.example.test）"] } });
  expect((await judge("bob")).now.key).toBe("follow");
  // 主人只许用一个，或只用本机：以前选的不在范围里，就按主人的来。
  expect((await call("owner", "PUT", "/api/settings", { materials: { judge: { use: "one", provider: "a", model: "m-a" } } })).status).toBe(200);
  expect(await judge()).toMatchObject({ now: { key: "a/m-a" }, options: [{ key: "a/m-a" }, { key: "local" }] });
  await call("owner", "PUT", "/api/settings", { materials: { judge: { use: "local", provider: "", model: "" } } });
  expect(await judge()).toMatchObject({ now: { key: "local", ready: false, goes: ["本机模型（这台机器上，不发出去）"] }, options: [{ key: "local" }] });
  expect((await call("ann", "PUT", "/api/lark/my-capture/judge", { use: "b/m-b" })).status).toBe(400);
  expect((await call("ann", "PUT", "/api/lark/my-capture/judge", { use: null })).body.chosen).toBeNull();
  // 能选的清单只给能管设置的人；成员改不了整个实例的。
  expect((await call("owner", "GET", "/api/materials/judges")).body.judges.map((j: { key: string }) => j.key)).toEqual(["follow", "a/m-a", "b/m-b", "local"]);
  expect((await call("ann", "GET", "/api/materials/judges")).status).toBe(403);
  expect((await call("ann", "PUT", "/api/settings", { materials: { judge: { use: "follow" } } })).status).toBe(403);
});

it("存之前试：拿最近几条问一次，说出哪几条算、哪几条没把握；什么都不存，不过模型的会话不拿去试", async () => {
  const before = await all(app.db, "select count(*) n from sources");
  const r = await call("ann", "POST", "/api/lark/my-capture/try-sentence", { conditions: about });
  expect(r.body).toMatchObject({ label: "跟随 omem 的决策模型", goes: ["甲 · m-a（api.openai.com）"] });
  expect(r.body.messages.map((m: { chat: string; text: string; applies: boolean | null }) => [m.chat, m.text, m.applies])).toEqual([["项目 A 群", "方案定了", false], ["项目 A 群", "岗位说明再看看", null], ["项目 A 群", "开始招聘了", true], ["小林", "晚上吃什么", false]]);
  expect([await all(app.db, "select count(*) n from sources"), await all(app.db, "select * from material_decisions"), await all(app.db, "select * from lark_messages"), await all(app.db, "select * from decisions")]).toEqual([before, [], [], []]);
  expect((await call("ann", "PUT", "/api/lark/my-capture/judge", { chat: { id: "oc_b", name: "小林", off: true } })).body.off).toEqual({ oc_b: "小林" });
  const again = (await call("ann", "POST", "/api/lark/my-capture/try-sentence", { conditions: { not: about } })).body.messages as { chat: string; applies: boolean | null }[];
  expect(again.map((m) => [m.chat, m.applies])).toEqual([["项目 A 群", true], ["项目 A 群", null], ["项目 A 群", false]]);
  expect((await call("ann", "POST", "/api/lark/my-capture/try-sentence", { conditions: { field: "name", op: "contains", value: "a" } })).status).toBe(400);
});

it("一条规则最多一句话，写法不对的拒绝；审计里不抄那句话", async () => {
  const add = (conditions: unknown, more: object = { collect: "skip" }) => call("ann", "POST", "/api/lark/my-capture/rules", { name: "招聘", conditions, ...more });
  for (const bad of [{ all: [about, about] }, { ...about, op: "contains" }, { ...about, value: ["一", "二"] }, { field: "name", op: "contains", value: "甲", unsure: "hold" }]) expect((await add(bad)).status, JSON.stringify(bad)).toBe(400);
  expect((await add(about, { scope: "private" })).body.error).toContain("按整个会话算");
  const { rule } = (await add({ ...about, unsure: "hold" })).body;
  expect((await call("ann", "GET", "/api/lark/my-capture")).body.rules[0].says).toBe("模型看内容判断“聊到招聘的”（判断不了就先不采集）");
  await call("ann", "PUT", `/api/lark/my-capture/rules/${rule.id}`, { enabled: false });
  await call("ann", "DELETE", `/api/lark/my-capture/rules/${rule.id}`);
  const log = JSON.stringify(await all(app.db, "select * from audit_events where action like 'capture.rule%'"));
  expect(log).toContain("capture.rule.remove");
  expect(log).not.toContain("聊到招聘的");
});

it("没有的记录改不了，别人的也改不了", async () => {
  expect((await call("bob", "POST", "/api/lark/my-capture/judged", { kind: "chat", target: "oc_a", messageId: "om_1", rule: "cr_x", applies: false })).status).toBe(404);
});
