import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { callTool } from "../../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { captureRules, captureSettings, saveCaptureRule, saveCaptureSetting } from "../../../../../src/kernel/identity/capture/rules.ts";
import { sourceRoute } from "../../../../../src/context/sources/intake/archive.ts";
import { startJudging } from "../../../../../src/context/sources/intake/ingest-homing.ts";
import { returnMemberDocs } from "../../../../../src/context/sources/intake/member-moves.ts";
import { createRun, stopWorker } from "../../../../../src/kernel/agent/run/runs.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { auditLog } from "../../../../../src/kernel/identity/permissions.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { boot } from "../../../../../src/main.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { captureRecentDocs, pollLark } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { testHome, testLarkConfig } from "../../../../helpers.ts";

const { app, server } = await boot(await testHome(), { port: 0, quiet: true, background: false });
// 本文件自己创建、取消和执行归档运行，不让后台同时领取。
stopWorker();
const cfg = testLarkConfig(app);
Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
cfg.capture = { ...cfg.capture, mode: "all", attachments: false, docs: false, calendar: false, minutes: false, backfill: { days: 0, policies: [], pagesPerMinute: 60, concurrency: 4 } };
await createSpace(app, { id: "project-a", name: "项目 A" });
for (const id of ["ann", "bob"]) {
  await createUser(app, { id, name: id === "ann" ? "小安" : "小波" });
  await linkIdentity(app, id, "lark", `ou_${id}`, { appId: "cli_omem" });
  await storeConnection(app, { userId: id, provider: "lark", accountId: `on_${id}`, accountName: id, scopes: scopesFor("lark", ["messages", "messages-p2p"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await setChatCapture(app, id, { group: true, p2p: true });
}
await addMember(app, "project-a", "ann", "editor");
const tokens: Record<string, string> = { ann: await createApiToken(app, "ann", "测试"), bob: await createApiToken(app, "bob", "测试"), owner: await createApiToken(app, "owner", "测试") };
afterAll(async () => { setLarkCliForTests(null); await server.close(); });
afterEach(async () => { for (const table of ["capture_settings", "capture_rules", "material_decisions"]) await run(app.db, `delete from ${table}`); });

const ORIGIN = "https://tenant.larkoffice.com";
let opened: Record<string, { title: string; text: string }>;
let fetched: string[];
let said: { id: string; text: string }[];
const chats = [
  { chat_id: "oc_group", name: "项目 A 群", chat_mode: "group", external: false },
  { chat_id: "oc_duty", name: "值班群", chat_mode: "group", muted: true, external: true },
  { chat_id: "oc_dm", name: "小王", chat_mode: "p2p", p2p_target_type: "user", p2p_target_id: "ou_wang" },
];
beforeEach(() => {
  [opened, fetched, said] = [{}, [], [{ id: "om_1", text: "周四上线退款流程" }]];
  setLarkCliForTests(async (args) => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+chat-list")) {
      const types = args[args.indexOf("--types") + 1].split(",");
      return { data: { chats: chats.filter((c) => types.includes(c.chat_mode === "p2p" ? "p2p" : "group") && !(args.includes("--exclude-muted") && c.muted)) } };
    }
    if (args.includes("+chat-messages-list"))
      return { data: { has_more: false, messages: args.includes("oc_dm") ? said.map((m, i) => ({ message_id: m.id, msg_type: "text", content: m.text, create_time: String(Date.now() - 60_000 + i * 1000), sender: { id: "ou_wang", name: "小王" } })) : [] } };
    if (args.includes("+search")) return { data: { has_more: false, results: Object.keys(opened).map((token) => ({ result_meta: { url: `${ORIGIN}/docx/${token}` } })) } };
    if (args.includes("+node-get")) throw new Error("131014 not in wiki");
    if (args.includes("+fetch")) {
      const token = args[args.indexOf("--doc") + 1].split("/").pop()!;
      fetched.push(token);
      return { data: { document: { document_id: `doc_${token}`, revision_id: 1, content: `<title>${opened[token].title}</title>\n${opened[token].text}` } } };
    }
    return { data: { messages: [], items: [], results: [], has_more: false } };
  });
});

async function call(who: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${app.baseUrl}/api/lark/my-capture${path}`, { method, headers: { authorization: `Bearer ${tokens[who]}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
}
const ctx = (userId: string, more: object = {}) => ({ app, runId: null, spaceId: userId === "owner" ? "personal" : `personal-${userId}`, spaces: null, tools: null, actor: "user" as const, userId, role: "assistant", ...more });
const dm = (space: string) => one<{ id: string; hash: string; space_id: string; visibility: string; text: string; meta: string }>(app.db, "select id, hash, space_id, visibility, text, meta from sources where uri = 'lark:oc_dm' and space_id = ? and deleted_at is null", space);

it("接口：列出、加改删、排序，只动自己的；会话清单写明口径和来自哪里", async () => {
  const saved = await call("ann", "POST", "/rules", { name: "免打扰的只存", conditions: { field: "muted", op: "is", value: true }, collect: "store" });
  const second = await call("ann", "POST", "/rules", { name: "单聊仅私下", conditions: { field: "kind", op: "equals", value: "p2p" }, scope: "private" });
  await call("ann", "PUT", "/setting", { target: "oc_group", name: "项目 A 群", collect: "skip" });
  const { body } = await call("ann", "GET", "");
  expect(body.settings).toMatchObject([{ kind: "chat", target: "oc_group", name: "项目 A 群", collect: "skip", scope: null }]);
  expect(body.rules.map((r: { says: string }) => r.says)).toEqual(["免打扰", "类型是 和同事的单聊"]);
  const list = (await call("ann", "GET", "/chats")).body.chats as { chatId: string; on: boolean; collect: object; scope: object }[];
  expect(Object.fromEntries(list.map((c) => [c.chatId, [c.on, c.collect, c.scope]]))).toEqual({
    oc_group: [true, { value: "skip", by: "setting" }, { value: "mine", by: "default" }],
    oc_duty: [true, { value: "store", by: "rule", rule: saved.body.rule.id, name: "免打扰的只存" }, { value: "mine", by: "default" }],
    oc_dm: [true, { value: "ingest", by: "default" }, { value: "private", by: "rule", rule: second.body.rule.id, name: "单聊仅私下" }],
  });
  expect((await call("bob", "GET", "")).body).toMatchObject({ settings: [], rules: [] });
  expect((await call("bob", "PUT", `/rules/${saved.body.rule.id}`, { enabled: false })).status).toBe(404);
  expect((await call("bob", "DELETE", `/rules/${saved.body.rule.id}`)).status).toBe(404);
  expect((await call("ann", "PUT", `/rules/${saved.body.rule.id}`, { enabled: false })).body.rule).toMatchObject({ enabled: false, collect: "store" });
  expect((await call("ann", "PUT", "/order", { ids: [second.body.rule.id, saved.body.rule.id] })).body.rules.map((r: { id: string }) => r.id)).toEqual([second.body.rule.id, saved.body.rule.id]);
  await call("ann", "DELETE", `/rules/${second.body.rule.id}`);
  expect((await captureRules(app, "ann")).map((r) => r.id)).toEqual([saved.body.rule.id]);
  expect((await call("ann", "GET", "/not-kept")).body).toEqual({ rows: [] });
});

it("试一条规则：只看会话属性，要看内容才知道的单独列出；空转和说不通的规则存不下", async () => {
  const tried = (conditions: object) => call("ann", "POST", "/try", { conditions }).then((r) => r.body);
  expect(await tried({ field: "external", op: "is", value: true })).toMatchObject({ looked: 3, matches: [{ chatId: "oc_duty" }], maybe: [] });
  expect(await tried({ all: [{ field: "name", op: "contains", value: "项目" }, { field: "text", op: "contains", value: "薪资" }] })).toMatchObject({ matches: [], maybe: [{ chatId: "oc_group" }] });
  const save = (rule: object) => call("ann", "POST", "/rules", { name: "试试", ...rule }).then((r) => r.status);
  expect(await save({ conditions: { field: "name", op: "contains", value: "面试" } })).toBe(400);
  expect(await save({ conditions: { field: "text", op: "contains", value: "体检" }, scope: "private" })).toBe(400);
  expect(await save({ conditions: { all: [{ field: "kind", op: "equals", value: "doc" }, { field: "text", op: "contains", value: "体检" }] }, scope: "private" })).toBe(200);
  expect(await save({ conditions: { field: "muted", op: "contains", value: "是" }, collect: "skip" })).toBe(400);
});

it("和助手说：看、单独设、加规则都只动自己的，每次改写有审计；不是本人这一轮说的不改", async () => {
  const tool = (who: string, args: object, more?: object) => callTool(ctx(who, more), "my_capture", args as Record<string, unknown>);
  expect((await tool("ann", { action: "chats" })).text).toContain("oc_duty 值班群（免打扰）：不采集（默认），跟着我（默认）");
  const set = await tool("ann", { action: "set", target: "oc_group", collect: "skip" });
  expect(set.text).toContain("怎么处理：不采集");
  const rule = await tool("ann", { action: "save_rule", rule: { name: "不收薪资", conditions: { field: "text", op: "contains", value: "薪资" }, collect: "skip" } });
  expect(rule.text).toContain("「不收薪资」：内容里的词包含 薪资 → 怎么处理：不采集");
  const [{ id }] = await captureRules(app, "ann");
  expect((await tool("bob", { action: "remove_rule", rule_id: id })).isError).toBe(true);
  expect(await captureSettings(app, "bob", "lark")).toEqual([]);
  expect((await auditLog(app, 20)).filter((a) => a.action.startsWith("capture.")).slice(0, 2).map((a) => [a.actor, a.action]).reverse()).toEqual([["ann", "capture.setting"], ["ann", "capture.rule.add"]]);
  const heard = await createRun(app, { kind: "ingest", userId: "ann", spaceId: "personal-ann", title: "整理", input: { sourceIds: [] } });
  expect((await tool("ann", { action: "remove_rule", rule_id: id }, { actor: "agent", runId: heard.id })).text).toContain("只听用户本人");
  expect((await tool("ann", { action: "view" }, { role: "ingest" })).isError).toBe(true);
  expect((await tool("ann", { action: "remove_rule", rule_id: id })).text).toContain("已删掉");
  expect((await tool("owner", { action: "set", target: "oc_group", collect: "store" })).isError).toBe(false);
  expect(await captureSettings(app, "owner", "lark")).toMatchObject([{ target: "oc_group", collect: "store" }]);
});

it("私聊设“可以共享”：参与归队判断，归过去以后接着往那份里写；改回“仅私下”就不再写过去", async () => {
  await pollMembers(app);
  expect(await sourceRoute(app, (await dm("personal-ann"))!.id)).toMatchObject({ mode: "binding", pending: 0 });
  await call("ann", "PUT", "/setting", { target: "oc_dm", scope: "shared" });
  const { id, hash } = (await dm("personal-ann"))!;
  expect(await sourceRoute(app, id)).toMatchObject({ mode: "fallback", pending: 1 });
  await run(app.db, "update runs set status = 'cancelled' where status in ('queued', 'running')");
  const reading = await createRun(app, { kind: "ingest", userId: "ann", spaceId: "personal-ann", title: "整理", input: { sourceIds: [id] } });
  const judging = await startJudging(app, reading.id, "personal-ann", [id], {});
  expect(judging.candidates).toMatchObject([{ id, shareable: true, member: "小安", allowed: ["project-a"] }]);
  expect(judging.section).toContain("一对一私聊也按内容判断归属");
  const r = await createRun(app, { kind: "archive", userId: "ann", spaceId: "personal-ann", title: "判断材料归属", input: { sourceIds: [id] } });
  const filed = await callTool({ ...ctx("ann"), runId: r.id, actor: "agent", role: "archivist" }, "classify_source", { source_id: id, hash, space: "project-a", reason: "讲的是项目 A", verdict: "business" });
  expect(filed.isError, filed.text).toBe(false);

  said.push({ id: "om_2", text: "灰度先开一成" });
  await pollMembers(app);
  expect((await dm("project-a"))!.text).toContain("灰度先开一成");
  expect(await dm("personal-ann")).toBeUndefined();

  const back = await call("ann", "PUT", "/setting", { target: "oc_dm", scope: "private" });
  expect(back.body.filed).toEqual(["项目 A"]);
  said.push({ id: "om_3", text: "这句只给我看" });
  await pollMembers(app);
  expect((await dm("project-a"))!.text).not.toContain("这句只给我看");
  expect(await dm("personal-ann")).toMatchObject({ visibility: "private", text: expect.stringContaining("这句只给我看") });
  expect((await returnMemberDocs(app, "ann", [id])).results).toMatchObject([{ id }]);
});

it("本人的单聊也一样：设了“可以共享”才判断归属；规则定的“仅私下”从第一条起就只有他读得到", async () => {
  await pollLark(app);
  const id = (await dm("personal"))!.id;
  expect(await sourceRoute(app, id)).toMatchObject({ pending: 0, reason: "私聊留在原处，只由本人手动归档" });
  await call("owner", "PUT", "/setting", { target: "oc_dm", scope: "shared" });
  expect(await sourceRoute(app, id)).toMatchObject({ pending: 1 });
  await call("owner", "PUT", "/setting", { target: "oc_dm", scope: "mine" });
  expect(await sourceRoute(app, id)).toMatchObject({ pending: 0 });
  await call("owner", "PUT", "/setting", { target: "oc_dm", scope: null });
  await saveCaptureRule(app, "owner", { name: "单聊仅私下", conditions: { field: "kind", op: "equals", value: "p2p" }, scope: "private" });
  said.push({ id: "om_9", text: "新的一条" });
  await pollLark(app);
  expect((await dm("personal"))!.visibility).toBe("private");
  // Said on the chat's page, it is the chat's own setting: the rule does not turn it back.
  const r = await fetch(`${app.baseUrl}/api/range`, { method: "PUT", headers: { authorization: `Bearer ${tokens.owner}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "source", id, range: "mine" }) });
  expect(r.status).toBe(200);
  said.push({ id: "om_10", text: "再一条" });
  await pollLark(app);
  expect((await dm("personal"))!).toMatchObject({ visibility: "space", text: expect.stringContaining("再一条") });
  expect(await captureSettings(app, "owner", "lark")).toMatchObject([{ target: "oc_dm", scope: "mine" }]);
});

it("文档：按名字和正文里的词不收，正文挡下的规则不变就不再读；“仅私下”“跟着我”不参与归队", async () => {
  opened = { Resume: { title: "小安的简历", text: "经历" }, Pay: { title: "表格", text: "薪资明细" }, Note: { title: "随手记", text: "想法" }, Plan: { title: "项目 A 方案", text: "上线步骤" } };
  const doc = (name: string) => one<{ id: string; visibility: string }>(app.db, "select id, visibility from sources where kind = 'doc' and title = ? and space_id = 'personal'", name);
  await saveCaptureRule(app, "owner", { name: "简历不收", conditions: { field: "name", op: "contains", value: "简历" }, collect: "skip" });
  await saveCaptureRule(app, "owner", { name: "薪资不收", conditions: { field: "text", op: "contains", value: "薪资" }, collect: "skip" });
  await saveCaptureRule(app, "owner", { name: "随手记只给我", conditions: { field: "name", op: "contains", value: "随手记" }, scope: "private", collect: "store" });
  await saveCaptureSetting(app, "owner", "lark", { kind: "doc", target: "Plan", url: `${ORIGIN}/docx/Plan`, scope: "mine" });
  const touched = new Map<string, Set<string>>();
  await captureRecentDocs(app, touched);
  await captureRecentDocs(app, touched);
  expect(fetched.sort()).toEqual(["Note", "Pay", "Plan", "Resume"]);
  expect([await doc("小安的简历"), await doc("表格")]).toEqual([undefined, undefined]);
  expect((await all<{ text: string }>(app.db, "select text from sources")).some((s) => s.text.includes("薪资"))).toBe(false);
  expect((await doc("随手记"))!.visibility).toBe("private");
  expect([...touched.get("personal")!]).toEqual([(await doc("项目 A 方案"))!.id]);
  expect(await sourceRoute(app, (await doc("项目 A 方案"))!.id)).toMatchObject({ mode: "fallback", pending: 0 });
  await run(app.db, "delete from capture_rules where name = '薪资不收'");
  await run(app.db, "update capture_rules set updated_at = '2999-01-01'");
  await captureRecentDocs(app, new Map());
  expect(await doc("表格")).toBeTruthy();
});
