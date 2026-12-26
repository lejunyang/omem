import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { callTool, toolList } from "../../../../src/agents/tools.ts";
import { getAsk } from "../../../../src/kernel/asks/asks.ts";
import { rungOf, setRung, suggestPromotion } from "../../../../src/kernel/asks/approval-ladder.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { pluginObjectKind, validateObject } from "../../../../src/kernel/modules/plugins/catalog/objects.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { parseFlow, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { itemObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { created, signIn, STORY } from "../../../fixtures/demo-delivery.ts";
import { yaml } from "../team/team-fixture.ts";
import { card, pending, setup, submit, teardown, tickets, work } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
beforeEach(async () => { app = await setup(); });
afterEach(() => { forgetPlugin("deskflow"); return teardown(app); });

/** 隔离运行的插件：工单只存在自己的数据目录里。`finds` 是有没有写 `find`；标题里带“断开”就建成以后报错。 */
async function desk(finds: boolean) {
  const dir = join(app.home, "plugins", "deskflow");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: deskflow\nname: 工单\ndescription: 测试用\npermissions: { write: true }\n");
  writeFileSync(join(dir, "server.mjs"), `import { existsSync, readFileSync, writeFileSync } from "node:fs";
export default (api) => {
  const file = api.dataDir + "/made.json", made = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
  api.tool({ name: "deskflow_open", description: "建工单", write: true, members: true, schema: api.z.object({ title: api.z.string(), idempotency_key: api.z.string() }),
    handler(ctx, a) {
      writeFileSync(file, JSON.stringify([...made(), { by: ctx.userId, key: a.idempotency_key }]));
      if (a.title.includes("断开")) throw new Error("连接断开了");
      return "已建 https://desk.example.test/t/" + made().length;
    } });
  api.object({ kind: "ticket", label: "工单", match: (url) => /^https:\\/\\/desk\\.example\\.test\\/t\\/(\\d+)$/.exec(url)?.[1] ?? null,
    statuses: { open: "处理中", closed: "已关闭" }, final: ["closed"],
    async read(ctx, key) { return { title: "工单 " + key, status: "open", link: "https://desk.example.test/t/" + key }; },
    create: { tool: "deskflow_open", fields: [{ id: "title", label: "标题", type: "text", required: true, from: "title" }],
      ${finds ? 'async find(ctx, key) { const n = made().findIndex((m) => m.key === key) + 1; return n ? "https://desk.example.test/t/" + n : null; },' : ""} } });
};
`);
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await trustPlugin(app, "deskflow", "isolated");
}
/** 一件要建工单的事项，走到那一段，点了“建”。 */
async function open(title: string) {
  await saveFlow(app, yaml("desk", [{ id: "ticket", name: "建工单", by: { object: "deskflow:ticket", create: true } }]), "owner");
  const id = (await upsertItem(app, undefined, { title, spaceId: "team", userId: "wang" }, "user")).id;
  await startFlow(app, id, "desk", { actor: "owner", userId: "wang" });
  await submit(app, await card(app, "request-ticket", "wang"));
  await work(app);
  return id;
}

it("隔离运行的插件也能建单，断开以后按幂等键认回来", async () => {
  await desk(true);
  const fine = await open("换一台显示器");
  expect(await itemObjects(app, fine, "wang")).toMatchObject([{ title: "工单 1", status: "open" }]);
  const lost = await open("断开的那张");
  expect(await itemObjects(app, lost, "wang")).toMatchObject([{ title: "工单 2" }]);
  expect(await pending(app, "request-ticket")).toEqual([]);
});

it("没有 find 的插件断在半路：不自己重试，请他先去看一眼", async () => {
  await desk(false);
  const id = await open("断开的那张");
  const ask = await card(app, "request-ticket", "wang");
  expect(ask.question).toMatch(/没建成：连接断开了。不能确定建成没有。先到系统里看一眼/);
  expect(await tickets(app)).toMatchObject([{ state: "asking", object_id: null }]);
  expect(await itemObjects(app, id, "wang")).toEqual([]);
});

it("create 的写法不对就装不上；流程里只有能建的对象写得了 create: true", () => {
  const base = { kind: "t", label: "单", statuses: { a: "开" }, final: ["a"] };
  const field = (f: object) => () => validateObject({ ...base, create: { tool: "x_new", fields: [{ id: "title", label: "标题", type: "text", ...f }] } } as never);
  expect(field({})).not.toThrow();
  expect(field({ type: "file" })).toThrow("type 只能是");
  expect(field({ from: "boss" })).toThrow("from 不认识");
  expect(field({ type: "choice", options: [{ value: "a", label: "甲" }] })).toThrow("2 到 12 个");
  expect(() => validateObject({ ...base, shipped: ["b"] })).toThrow("shipped 必须都在 final 里");
  expect(() => validateObject({ ...base, actions: [{ id: "x", label: "x", tool: "t_x", to: "b" }] })).toThrow("to 要在 statuses 里");
  const flow = (object: string) => () => parseFlow(yaml("f", [{ id: "s", name: "建单", by: { object, create: true } }]));
  expect(flow(STORY)).not.toThrow();
  expect(flow("demoflow:release")).toThrow("发布单不能替人建");
  expect(flow("code-work")).toThrow("编码交办不能替人建");
});

it("助手自己调建单、改单子的工具：每次先问；主人放开的只算他自己的；连着同意 5 次问要不要自动，上线合并的不问", async () => {
  await signIn(app, "wang");
  await signIn(app, "owner");
  expect(toolList().some((t) => t.name === "demoflow_story_create")).toBe(true);
  expect(rungOf(app, "demoflow_story_create")).toBe("ask");
  await setRung(app, "demoflow_story_create", "free");
  app.config.approvals.waitSeconds = 0;
  const call = async (userId: string) => {
    const r = await createRun(app, { kind: "agent", spaceId: "team", title: "x", userId, input: {} });
    return callTool({ app, runId: r.id, spaceId: "team", spaces: ["team"], writable: ["team"], tools: null, actor: "agent", role: "assistant", userId }, "demoflow_story_create", { title: "越过受理卡", idempotency_key: "k" });
  };
  expect((await call("wang")).text).toContain("需要本人批准");
  expect(created(app)).toEqual([]);
  expect((await call("owner")).isError).toBe(false);
  expect(created(app).map((c) => c.by)).toEqual(["owner"]);

  const five = async (tool: string) => {
    await setRung(app, tool, "ask");
    for (let i = 0; i < 5; i++) await run(app.db, "insert into asks(id,user_id,kind,question,options,allow_text,tool,status,approved,consumed,created_at,answered_at,context) values(?,'owner','approval','','[]',1,?,'answered',1,1,?,?,'{}')", `${tool}${i}`, tool, new Date().toISOString(), new Date().toISOString());
  };
  await five("demoflow_story_online");
  expect(await suggestPromotion(app, { tool: "demoflow_story_online", userId: "owner" }, () => true)).toBeNull();
  const asked = (await suggestPromotion(app, { tool: "demoflow_story_online", userId: "owner" }, () => true, 5))!;
  expect((await getAsk(app, asked.id)).question).toContain("最近 5 次你都批准了");
  expect(pluginObjectKind(STORY)!.actions![0].to).toBe("online");
});
