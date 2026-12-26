import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool } from "../../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { captureBook, everyoneRules, hasSentences, refused, saveCaptureRule, saveCaptureSetting, theirWord, type CaptureCondition, type CaptureFacts } from "../../../../../src/kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../../../src/kernel/identity/capture/screen.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { auditLog } from "../../../../../src/kernel/identity/permissions.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { boot } from "../../../../../src/main.ts";
import { importLarkDocument, readAs } from "../../../../../src/adapters/channels/lark/docs/import.ts";
import { docRules } from "../../../../../src/adapters/channels/lark/docs/lark-doc-filter.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { chatCapture } from "../../../../../src/adapters/channels/lark/personal/chats.ts";
import { hear } from "../../../../../src/adapters/channels/lark/personal/screen.ts";
import { testHome, testLarkConfig } from "../../../../helpers.ts";
import { fakeJudge } from "../../../../kernel/identity/capture/fake-judge.ts";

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
    if (args.includes("+fetch")) {
      const key = args[args.indexOf("--doc") + 1].split("/").at(-1);
      return { data: { document: { document_id: key, revision_id: 1, content: "<title>项目 A 手册</title>\n面试练习" } } };
    }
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

it("只定怎么处理，写一句话说明要排除所有聊天类型", async () => {
  const save = (rule: object) => call("owner", "POST", "/everyone-capture/rules", { name: "试试", ...rule });
  expect(await save({ conditions: NAMED("面试"), scope: "private" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("谁能看到由每个人自己定") } });
  expect(await save({ conditions: NAMED("面试") })).toMatchObject({ status: 400 });
  expect(await save({ conditions: { field: "about", op: "equals", value: "聊到招聘的" }, collect: "skip" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("一句话说明") } });
  for (const kind of ["group", "topic", "p2p", "bot"]) {
    const conditions = { all: [{ field: "kind", op: "in", value: ["doc", kind] }, about] };
    expect(await save({ conditions, collect: "skip" })).toMatchObject({ status: 400, body: { error: "全局的一句话说明只能管文档、日程和妙记：在条件里限定类型" } });
  }
  expect(await save({ conditions: { all: [docs, about, about] }, collect: "skip" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("最多写一句话") } });
  expect(await all(app.db, "select 1 from capture_rules")).toEqual([]);
});

const docs = { field: "kind", op: "equals", value: "doc" } as const;
const about = { field: "about", op: "equals", value: "讲薪酬、绩效或面试的" } as const;
const conditions: CaptureCondition = { all: [docs, about] };
const globalRule = { name: "人事文档不收", conditions, collect: "skip" } as const;
const url = (key: string) => `https://tenant.larkoffice.com/docx/${key}`;
const stored = (key: string) => one<{ text: string; meta: string }>(app.db, "select text, meta from sources where space_id = ? and uri = ? and deleted_at is null", "personal-ann", url(key));
const read = (key: string) => readAs(app, "ann", async () => {
  const { skip, scope, judge } = await docRules(app, "ann");
  return importLarkDocument(app, "personal-ann", url(key), { depth: 0, archive: true, skip, scope, judge });
});

it("成员看得到全局句子，审计隐去原句；拦下的文档能逐篇收回，判错三次也不提改写", async ({ onTestFinished }) => {
  const model = fakeJudge(app, () => 0.98);
  onTestFinished(model.stop);
  const saved = await call("owner", "POST", "/everyone-capture/rules", globalRule);
  expect(saved.status).toBe(200);
  const { id } = saved.body.rule;
  expect((await call("ann", "GET", "/my-capture")).body).toMatchObject({ rules: [], everyone: [{ id, conditions, says: expect.stringContaining(about.value) }] });
  const view = await callTool({ app, runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "user", userId: "ann", role: "assistant" }, "my_capture", { action: "view" });
  expect(view.text).toContain(about.value);
  const audit = (await auditLog(app, 20)).find((a) => a.target === id)!;
  expect(audit.detail).toMatchObject({ to: { conditions: { all: [docs, { ...about, value: "…" }] } } });
  for (const key of ["First", "Second", "Third"]) {
    await expect(read(key)).rejects.toThrow("全局采集规则“人事文档不收”");
    expect(await stored(key)).toBeUndefined();
    expect((await call("ann", "GET", "/my-capture/not-kept")).body.rows).toMatchObject([{ kind: "doc", target: url(key), rule: id, ruleName: globalRule.name, everyone: true, sure: 0.98 }]);
    expect(await call("ann", "POST", "/my-capture/judged", { kind: "doc", target: url(key), rule: id, applies: false })).toEqual({ status: 200, body: { gone: false, proposed: false } });
    expect((await stored(key))?.text).toContain("面试练习");
  }
  expect(model.asked).toHaveLength(3);
  expect(await all(app.db, "select id from proposals where kind = 'capture-sentence'")).toEqual([]);
});

it("个人规则照收或单独设过文档时，全局句子不问模型", async ({ onTestFinished }) => {
  const model = fakeJudge(app, () => 1);
  onTestFinished(model.stop);
  await saveCaptureRule(app, "owner", globalRule, undefined, true);
  const own = await saveCaptureRule(app, "ann", { name: "手册照收", conditions: NAMED("手册"), collect: "ingest" });
  await read("Manual");
  expect((await stored("Manual"))?.text).toContain("面试练习");
  await saveCaptureRule(app, "ann", { enabled: false }, own.id);
  await saveCaptureSetting(app, "ann", "lark", { kind: "doc", target: "Exception", collect: "store" });
  await read("Exception");
  expect((await stored("Exception"))?.text).toContain("面试练习");
  expect(model.asked).toEqual([]);
});

it("只有全局句子时，群消息走原来的路径，机器人和成员都不问模型", async ({ onTestFinished }) => {
  const model = fakeJudge(app, () => 1);
  onTestFinished(model.stop);
  const message = { message_id: "om_group", msg_type: "text", content: "面试练习", create_time: String(Date.now()) };
  const receive = async () => {
    const does = await (await chatCapture(app, "ann"))(lunch);
    const heard = await hear(app, { ...lunch, userId: "ann", does, space: () => "personal-ann", messages: [message] });
    return { policy: await does.of(message), messages: heard.messages, store: heard.store, scope: heard.scope };
  };
  const before = await receive();
  await saveCaptureRule(app, "owner", globalRule, undefined, true);
  expect(await hasSentences(app, "owner")).toBe(false);
  expect(await receive()).toEqual(before);
  expect(model.asked).toEqual([]);
});

it("全局句子用的模型停了一小时，文档从暂缓采集转为收下并标记还没判过", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const model = fakeJudge(app, () => 1);
  onTestFinished(model.stop);
  model.down = true;
  await saveCaptureRule(app, "owner", globalRule, undefined, true);
  await expect(read("Later")).rejects.toBeInstanceOf(MaterialHeld);
  expect(await stored("Later")).toBeUndefined();
  vi.setSystemTime(Date.now() + 3600_000);
  await read("Later");
  expect(JSON.parse((await stored("Later"))!.meta)).toMatchObject({ labels: ["还没判过"], scopeBy: "unjudged", captureScope: "mine" });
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
