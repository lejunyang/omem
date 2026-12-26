import { seqEach } from "../../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { scopesFor } from "../../../../src/kernel/identity/features.ts";
import { importUrl, isLarkImportUrl } from "../../../../src/context/sources/import.ts";
import { findSourceByUri, getSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { peopleDue, workFacts } from "../../../../src/context/work/work-state-job.ts";
import { resetLarkAuthForTests, watchOwnerLogin } from "../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { larkActor, onOwnerLoginMissing, setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { messageText } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";

const origin = "https://tenant.larkoffice.com";
const doc = (name: string) => `${origin}/docx/${name}`;
const since = "2030-01-01T00:00:00.000Z";
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setLarkCliForTests(null);
  onOwnerLoginMissing(null);
  resetLarkAuthForTests();
  for (const app of apps.splice(0)) app.db.close();
  syncModules({});
});

async function setup(disabled: string[] = []) {
  const app = await testApp(await testHome({ modules: { disabled }, timezone: "UTC" }));
  apps.push(app);
  return app;
}

it("材料导入走调用者的飞书登录，原样带入深度、归档与跳过参数", async () => {
  const app = await setup();
  testLarkConfig(app).appId = "cli_example";
  const user = await createUser(app, { id: "member", name: "小王" });
  const space = await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, space.id, user.id, "editor");
  await storeConnection(app, { userId: user.id, provider: "lark", accountId: "member_example", accountName: user.name, scopes: scopesFor("lark", ["docs"]), accessToken: "example-token" });

  const reads: { url: string; reader?: string }[] = [];
  const content: Record<string, string> = {
    [doc("Root")]: `附录 ${doc("Child")}，跳过 ${doc("Skipped")}`,
    [doc("Child")]: `继续读 ${doc("Grandchild")}`,
    [doc("Delegated")]: "成员读取的文件",
    [doc("Owner")]: "本人读取的文件",
  };
  setLarkCliForTests(async (args, _cwd, reader) => {
    if (args[0] === "wiki" && args[1] === "+node-get") throw new Error("131014 not mounted in wiki");
    if (args[0] !== "docs" || args[1] !== "+fetch") throw new Error(`unexpected ${args.join(" ")}`);
    const url = args[args.indexOf("--doc") + 1];
    if (!(url in content)) throw new Error(`unexpected doc ${url}`);
    reads.push({ url, reader });
    return { ok: true, data: { document: { document_id: url.split("/").at(-1), revision_id: 1, content: `<title>项目 A 文档</title>\n${content[url]}` } } };
  });

  const skip = vi.fn(async (url: string) => url === doc("Skipped") ? "已跳过" : null);
  expect(isLarkImportUrl(doc("Root"))).toBe(true);
  const imported = await importUrl(app, space.id, doc("Root"), { user: user.id, depth: 1, archive: true, skip });
  expect(reads).toEqual([{ url: doc("Root"), reader: user.id }, { url: doc("Child"), reader: user.id }]);
  expect(skip).toHaveBeenCalledWith(doc("Skipped"));
  expect(imported.related).toHaveLength(1);
  expect(imported.missing).toEqual([]);
  expect((await getSource(app, imported.id)).meta).toMatchObject({ capturedBy: user.id, depth: 1 });
  expect((await getSource(app, imported.related![0])).meta).toMatchObject({ capturedBy: user.id, depth: 0 });
  expect(await sourceRoute(app, imported.id)).toMatchObject({ mode: "binding" });

  const beforeCall = vi.fn();
  const delegated = await larkActor.run({ app, userId: user.id, ruleId: "rule_example", runId: "r_example", beforeCall },
    () => importUrl(app, space.id, doc("Delegated"), { user: "owner", depth: 0 }));
  expect(beforeCall).toHaveBeenCalled();
  expect(reads.at(-1)).toEqual({ url: doc("Delegated"), reader: user.id });
  expect((await getSource(app, delegated.id)).meta).toMatchObject({ capturedBy: user.id, ruleCapture: true });

  const owner = await importUrl(app, "personal", doc("Owner"), { user: "owner", depth: 0 });
  expect(reads.at(-1)).toEqual({ url: doc("Owner"), reader: undefined });
  expect((await getSource(app, owner.id)).meta.capturedBy).toBe("owner");
});

it("后台导入遇到本人飞书登录失效，仍按六小时节奏提醒", async () => {
  const app = await setup();
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  const minute = 60_000;
  const lastAsked = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(lastAsked + 40 * minute);
  await run(app.db, "insert into kv(key,value) values('lark_relogin_asked_at', ?)", String(lastAsked));
  const cli = vi.fn(async (args: string[]) => {
    if (args[0] === "auth") throw new Error("测试结束授权请求");
    return { ok: false, error: { type: "authentication", message: "token_missing" } };
  });
  setLarkCliForTests(cli);
  watchOwnerLogin(app);

  const importInBackground = () => importUrl(app, "personal", doc("Owner"), { user: "owner", depth: 0 });
  await expect(importInBackground()).rejects.toThrow(/没有确认/);
  expect(cli.mock.calls.map(([args]) => args[0])).toEqual(["docs"]);

  clock.mockReturnValue(lastAsked + 6 * 60 * minute);
  await expect(importInBackground()).rejects.toThrow(/token_missing/);
  expect(cli.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([["docs", "+fetch"], ["docs", "+fetch"], ["auth", "login"]]);
});

it("关闭飞书后，文档地址回 400，普通网页仍走网页导入", async () => {
  const app = await setup(["lark"]);
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<title>项目 A</title><p>网页正文</p>", { headers: { "content-type": "text/html" } }));
  expect(isLarkImportUrl(doc("Root"))).toBe(false);
  await expect(importUrl(app, "personal", doc("Root"), { user: "owner" })).rejects.toMatchObject({ status: 400, message: "这个地址需要启用 lark 模块" });
  expect(fetch).not.toHaveBeenCalled();
  const imported = await importUrl(app, "personal", "https://example.com/project", { user: "owner" });
  expect(await getSource(app, imported.id)).toMatchObject({ kind: "web", title: "项目 A" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("关闭飞书后，匹配该地址的插件解析器仍能导入文档", async () => {
  const app = await setup(["lark"]);
  const url = doc("Export");
  const undo: (() => void)[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<p>导出正文</p>", {
    headers: { "content-type": "text/html" },
  }));
  const plugin = manifestSchema.parse({ id: "sample", name: "示例导入", permissions: { sourceParser: true } });
  try {
    registerProcessHooks(plugin, undo).sourceParser({
      id: "document", label: "示例文档", match: { urlPatterns: [`${origin}/docx/*`] },
      async parse(_ctx, { bytes }) {
        return { title: "项目 A 文档", text: `解析结果：${new TextDecoder().decode(bytes)}` };
      },
    });
    app.config.documents.parserOrder = ["sample:document"];

    const result = await callTool({ app, userId: "owner", spaceId: "personal", spaces: null, actor: "agent", runId: null, tools: null }, "import_url", { url });
    expect(result).toMatchObject({ isError: false, text: expect.stringContaining("已保存材料") });
    expect(fetch).toHaveBeenCalledWith(url, expect.anything());
    const source = (await findSourceByUri(app, "personal", url))!;
    expect(source).toMatchObject({ kind: "web", title: "项目 A 文档", meta: { parser: { id: "sample:document" } } });
    expect(await sourceText(app, source.id)).toBe("解析结果：<p>导出正文</p>");
  } finally {
    for (const stop of undo) stop();
  }
});

it("近况的文档链接和人物卡正文等同原解析，关模块后正文为空", async () => {
  const app = await setup();
  const docUrl = doc("Plan");
  const source = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: docUrl, title: "项目 A 计划", text: "示例计划" });
  const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_example", title: "项目 A 私聊", text: "示例聊天" });
  const rows = [
    { id: "om_owner", sender: "ou_owner", name: "本人", kind: "owner", msg_type: "post", content: JSON.stringify({ title: "计划", content: [[{ href: docUrl }]] }), at: "2030-01-02T03:04:00.000Z" },
    { id: "om_first", sender: "ou_member", name: "小王", kind: "user", msg_type: "text", content: JSON.stringify({ text: "收到\n我核对一下" }), at: "2030-01-02T03:05:00.000Z" },
    { id: "om_second", sender: "ou_member", name: "小王", kind: "user", msg_type: "file", content: JSON.stringify({ file_name: "结果.csv" }), at: "2030-01-02T03:06:00.000Z" },
  ];
  await run(app.db, "insert into lark_cursors(chat_id,name,kind) values('oc_example','项目 A 私聊','p2p')");
  await seqEach(rows, async (r, i) => {
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms,source_id,line) values(?,'oc_example',?,?,?,?,?,?,?,?)",
      r.id, r.sender, r.name, r.kind, r.msg_type, r.content, Date.parse(r.at), chat.id, i + 1);
  });
  const lines = (text: typeof messageText) => rows.map((r, i) => {
    const stamp = new Date(r.at).toLocaleString("zh-CN", { hour12: false, timeZone: "UTC", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    return `  - ${stamp}「项目 A 私聊」${r.name}：${text(r).replace(/\s+/g, " ")} src:${chat.id}#L${i + 1}`;
  });

  expect((await workFacts(app, { since })).docs).toEqual([{ id: source.id, title: "项目 A 计划", space: "personal", how: "发过链接", at: rows[0].at }]);
  expect((await peopleDue(app, { since, limit: 2 }))[0].lines).toEqual(lines(messageText));

  app.config.modules.disabled = ["lark"];
  syncModules(app.config);
  expect((await workFacts(app, { since })).docs).toEqual([]);
  expect((await peopleDue(app, { since, limit: 2 }))[0].lines).toEqual(lines(() => ""));
});
