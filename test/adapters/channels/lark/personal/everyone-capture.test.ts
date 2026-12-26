import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { callTool } from "../../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { captureBook, everyoneRules, refused, saveCaptureRule, saveCaptureSetting, theirWord, type CaptureFacts } from "../../../../../src/kernel/identity/capture/rules.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { auditLog } from "../../../../../src/kernel/identity/permissions.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { boot } from "../../../../../src/main.ts";
import { docRules } from "../../../../../src/adapters/channels/lark/docs/lark-doc-filter.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { chatCapture } from "../../../../../src/adapters/channels/lark/personal/chats.ts";
import { testHome, testLarkConfig } from "../../../../helpers.ts";

/** 主人写给所有人的全局规则（docs/v2/context/capture-privacy.md 3.8）：排在每个人自己说的后面、按类型的默认前面。 */
const { app, server } = await boot(await testHome(), { port: 0, quiet: true, background: false });
const cfg = testLarkConfig(app);
Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
cfg.capture = { ...cfg.capture, mode: "all", attachments: false, docs: false, calendar: false, minutes: false, backfill: { days: 0, policies: [], pagesPerMinute: 60, concurrency: 4 } };
for (const id of ["ann", "bob"]) {
  await createUser(app, { id, name: id === "ann" ? "小安" : "小波" });
  await linkIdentity(app, id, "lark", `ou_${id}`, { appId: "cli_omem" });
  await storeConnection(app, { userId: id, provider: "lark", accountId: `on_${id}`, accountName: id, scopes: scopesFor("lark", ["messages", "messages-p2p"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
}
const tokens: Record<string, string> = { ann: await createApiToken(app, "ann", "测试"), owner: await createApiToken(app, "owner", "测试") };
afterAll(async () => { setLarkCliForTests(null); await server.close(); });

const chats = [{ chat_id: "oc_lunch", name: "聚餐群", chat_mode: "group" }, { chat_id: "oc_duty", name: "值班群", chat_mode: "group", muted: true }];
let asked: string[];
beforeEach(async () => {
  asked = [];
  for (const id of ["ann", "bob"]) await setChatCapture(app, id, { group: true, p2p: true, policies: {} });
  setLarkCliForTests(async (args, _cwd, who) => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+chat-list")) return { data: { chats: chats.filter((c) => !(args.includes("--exclude-muted") && c.muted)) } };
    if (args.includes("+chat-messages-list")) {
      const chat = args[args.indexOf("--chat-id") + 1];
      asked.push(`${who} ${chat}`);
      return { data: { has_more: false, messages: [{ message_id: `om_${chat}`, msg_type: "text", content: "周五聚一下", create_time: String(Date.now() - 60_000), sender: { id: "ou_wang", name: "小王" }, mentions: [{ id: "ou_ann", name: "小安" }] }] } };
    }
    return { data: { messages: [], items: [], results: [], has_more: false } };
  });
});
afterEach(async () => { for (const table of ["capture_settings", "capture_rules", "material_decisions"]) await run(app.db, `delete from ${table}`); });

async function call(who: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${app.baseUrl}/api/lark${path}`, { method, headers: { authorization: `Bearer ${tokens[who]}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
}
const NAMED = (value: string) => ({ field: "name", op: "contains", value }) as const;
const lunch = { chatId: "oc_lunch", name: "聚餐群", kind: "group", muted: false } as const, duty = { chatId: "oc_duty", name: "值班群", kind: "group", muted: true } as const;
const does = async (who: string, chat: typeof lunch | typeof duty) => { const { value, by } = (await (await chatCapture(app, who))(chat)).policy; return [value, by]; };

it("先后：单独设的 → 自己的规则 → 自己给类型选的 → 全局规则 → 按类型的默认；主人自己也按它来", async () => {
  expect(await does("ann", lunch)).toEqual(["involved", "default"]);
  const everyone = await saveCaptureRule(app, "owner", { name: "聚餐群不采集", conditions: NAMED("聚餐"), collect: "skip" }, undefined, true);
  expect((await (await chatCapture(app, "ann"))(lunch)).policy).toEqual({ value: "skip", by: "rule", rule: everyone.id, name: "聚餐群不采集", everyone: true });
  expect([await does("bob", lunch), await does("owner", lunch)]).toEqual([["skip", "rule"], ["skip", "rule"]]);
  await setChatCapture(app, "ann", { policies: { group: "store" } });
  expect(await does("ann", lunch)).toEqual(["store", "default"]);
  await saveCaptureRule(app, "ann", { name: "聚餐照常", conditions: NAMED("聚餐"), collect: "ingest" });
  expect((await (await chatCapture(app, "ann"))(lunch)).policy).toMatchObject({ value: "ingest", by: "rule", name: "聚餐照常" });
  expect((await (await chatCapture(app, "ann"))(lunch)).policy).not.toHaveProperty("everyone");
  await saveCaptureSetting(app, "ann", "lark", { kind: "chat", target: "oc_lunch", collect: "involved" });
  expect(await does("ann", lunch)).toEqual(["involved", "setting"]);
  expect(await does("bob", lunch)).toEqual(["skip", "rule"]);
});

it("能把默认不采集的放回来，自己选过这一类的除外；给别的类型选过不算", async () => {
  await saveCaptureRule(app, "owner", { name: "值班的照常", conditions: NAMED("值班"), collect: "ingest" }, undefined, true);
  expect(await does("ann", duty)).toEqual(["ingest", "rule"]);
  await setChatCapture(app, "ann", { policies: { group: "store" } });
  expect(await does("ann", duty)).toEqual(["ingest", "rule"]);
  await setChatCapture(app, "ann", { policies: { group: "store", muted: "skip" } });
  expect(await does("ann", duty)).toEqual(["skip", "default"]);
});

it("说了不采集就不向飞书要，@ 他的也不破例；记下是哪条全局规则", async () => {
  const { id } = await saveCaptureRule(app, "owner", { name: "聚餐群不采集", conditions: NAMED("聚餐"), collect: "skip" }, undefined, true);
  await pollMembers(app);
  expect(asked.filter((a) => a.endsWith("oc_lunch"))).toEqual([]);
  const rows = (await call("ann", "GET", "/my-capture/not-kept")).body.rows as { target: string }[];
  expect(rows.find((r) => r.target === "oc_lunch")).toMatchObject({ by: "rule", rule: id, ruleName: "聚餐群不采集", everyone: true });
  expect(rows.find((r) => r.target === "oc_duty")).toMatchObject({ by: "default" });
  expect(rows.find((r) => r.target === "oc_duty")).not.toHaveProperty("everyone");
  expect((await callTool({ app, runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "user", userId: "ann", role: "assistant" }, "my_capture", { action: "why" })).text).toContain("聚餐群：全局规则“聚餐群不采集”");
});

it("文档：全局规则按名字定，自己选的“不采集我的个人文档库”先于它", async () => {
  await saveCaptureRule(app, "owner", { name: "简历不采集", conditions: NAMED("简历"), collect: "skip" }, undefined, true);
  await saveCaptureRule(app, "owner", { name: "手册照常", conditions: NAMED("手册"), collect: "ingest" }, undefined, true);
  const book = await captureBook(app, "ann", "lark"), facts: CaptureFacts = { kind: "doc", target: ["Doc"], name: "项目 A 手册" };
  const cv = book.collect({ ...facts, name: "小安的简历" }, "ingest");
  expect([cv.value, refused(cv), theirWord(cv)]).toEqual(["skip", true, false]);
  expect(book.collect(facts, { own: "skip" })).toEqual({ value: "skip", by: "default" });
  expect([book.mayKeep(facts, { own: "skip" }), book.mayKeep({ ...facts, name: "小安的简历" }, "ingest"), book.mayKeep(facts, "skip")]).toEqual([false, false, true]);
  expect(book.rules).toBe(2);
  const read = async (title: string) => (await docRules(app, "ann")).skip("https://tenant.larkoffice.com/docx/Doc", { title, text: "正文" });
  expect([await read("小安的简历"), await read("项目 A 手册")]).toEqual(["全局采集规则“简历不采集”", null]);
});

it("只有主人能改，成员看得到；和各人自己的规则互不混；改动写审计", async () => {
  const rule = { name: "聚餐群不采集", conditions: NAMED("聚餐"), collect: "skip" };
  expect((await call("ann", "POST", "/everyone-capture/rules", rule)).status).toBe(403);
  const { id } = (await call("owner", "POST", "/everyone-capture/rules", rule)).body.rule;
  const second = (await call("owner", "POST", "/everyone-capture/rules", { name: "值班的照常", conditions: NAMED("值班"), collect: "ingest" })).body.rule.id;
  for (const [method, path, body] of [["PUT", `/everyone-capture/rules/${id}`, { enabled: false }], ["DELETE", `/everyone-capture/rules/${id}`], ["PUT", "/everyone-capture/order", { ids: [second, id] }]] as const)
    expect((await call("ann", method, path, body)).status).toBe(403);
  // By the way of one's own, not even the owner reaches them.
  expect((await call("ann", "PUT", `/my-capture/rules/${id}`, { enabled: false })).status).toBe(404);
  expect((await call("owner", "DELETE", `/my-capture/rules/${id}`)).status).toBe(404);
  const seen = (await call("ann", "GET", "/my-capture")).body;
  expect([seen.rules, seen.everyone.map((r: { name: string; says: string }) => [r.name, r.says])]).toEqual([[], [["聚餐群不采集", "名字包含 聚餐"], ["值班的照常", "名字包含 值班"]]]);
  expect((await call("owner", "GET", "/my-capture")).body).toMatchObject({ rules: [], everyone: [{ id }, { id: second }] });
  expect((await call("owner", "PUT", "/everyone-capture/order", { ids: [second, id] })).body.rules.map((r: { id: string }) => r.id)).toEqual([second, id]);
  expect((await call("owner", "PUT", `/everyone-capture/rules/${id}`, { enabled: false })).body.rule).toMatchObject({ enabled: false, collect: "skip" });
  expect(await does("ann", lunch)).toEqual(["involved", "default"]);
  await call("owner", "DELETE", `/everyone-capture/rules/${second}`);
  expect((await everyoneRules(app)).map((r) => r.id)).toEqual([id]);
  expect((await auditLog(app, 20)).filter((a) => a.action.startsWith("capture.everyone.")).slice(0, 5).map((a) => a.action).reverse()).toEqual(["capture.everyone.add", "capture.everyone.add", "capture.everyone.order", "capture.everyone.change", "capture.everyone.remove"]);
  expect(await one<{ by: string }>(app.db, "select updated_by \"by\" from capture_rules where id = ?", second)).toEqual({ by: "owner" });
});

it("只定怎么处理：不能定谁能看到，也不能写一句话说明", async () => {
  const save = (rule: object) => call("owner", "POST", "/everyone-capture/rules", { name: "试试", ...rule });
  expect(await save({ conditions: NAMED("面试"), scope: "private" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("谁能看到由每个人自己定") } });
  expect(await save({ conditions: NAMED("面试") })).toMatchObject({ status: 400 });
  expect(await save({ conditions: { field: "about", op: "equals", value: "聊到招聘的" }, collect: "skip" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("一句话说明") } });
  expect(await all(app.db, "select 1 from capture_rules")).toEqual([]);
});

it("助手看设置时说得出全局规则，也说明改不了", async () => {
  const view = () => callTool({ app, runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "user", userId: "ann", role: "assistant" }, "my_capture", { action: "view" });
  expect((await view()).text).not.toContain("全局规则");
  await saveCaptureRule(app, "owner", { name: "聚餐群不采集", conditions: NAMED("聚餐"), collect: "skip" }, undefined, true);
  const { text } = await view();
  expect(text).toContain("只有 omem 的主人能在 设置 → 采集 → 消息采集 里改");
  expect(text).toContain("「聚餐群不采集」：名字包含 聚餐 → 怎么处理：不采集");
  expect((await callTool({ app, runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "user", userId: "ann", role: "assistant" }, "my_capture", { action: "chats" })).text).toContain("oc_lunch 聚餐群：不采集（全局规则“聚餐群不采集”）");
});
