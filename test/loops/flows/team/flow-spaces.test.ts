import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { callTool } from "../../../../src/agents/tools.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { packPlugin } from "../../../../src/kernel/modules/plugins/pack.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { flowEditedBy, listFlows, runnerApproved, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { stagePlugin } from "../flow-plugin-fixture.ts";
import { close, team, yaml } from "./team-fixture.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let t: Awaited<ReturnType<typeof team>>;
beforeEach(async () => { t = await team(); });
afterEach(() => close(t));

const wait = [{ id: "do", name: "开发", by: "wait" }];
const put = (user: string, id: string, stages: object[] = wait, rest: object = {}) => t.call(user, "PUT", `/flows/${id}`, { yaml: yaml(id, stages, rest) });
const ids = async (user: string) => (await t.call(user, "GET", "/flows")).json().flows.map((f: { id: string; canEdit: boolean }) => `${f.id}${f.canEdit ? "*" : ""}`);

it("空间管理者改得了自己空间的，改不了通用的和别的空间的；别的空间看不到", async () => {
  await saveFlow(t.app, yaml("shared", wait), "owner");
  expect((await put("lead", "ours", wait, { space: "team" })).statusCode).toBe(200);
  expect((await put("boss", "theirs", wait, { space: "other" })).statusCode).toBe(200);

  expect(await ids("lead")).toEqual(["ours*", "shared"]);
  expect(await ids("lin")).toEqual(["ours", "shared"]);
  expect(await ids("boss")).toEqual(["shared", "theirs*"]);
  expect(await ids("owner")).toEqual(["ours*", "shared*", "theirs*"]);

  const denied = async (r: Promise<{ statusCode: number }>) => expect((await r).statusCode).toBe(403);
  await denied(put("lin", "ours", wait, { space: "team" }));
  await denied(put("lead", "shared"));
  await denied(put("lead", "new-shared"));
  await denied(put("lead", "theirs", wait, { space: "team" }));
  await denied(put("lead", "ours", wait, { space: "other" }));
  await denied(put("lead", "ours"));
  // 人人都管着自己的个人空间，那里不能有自己的流程。
  await denied(put("lead", "private", wait, { space: personalSpaceId("lead") }));
  await denied(t.call("lin", "POST", "/flows/validate", { yaml: yaml("mine", wait) }));
  await denied(t.call("lead", "DELETE", "/flows/shared"));
  await denied(t.call("lead", "DELETE", "/flows/theirs"));
  await denied(t.call("lin", "DELETE", "/flows/ours"));
  expect((await t.call("lead", "POST", "/flows/validate", { yaml: yaml("mine", wait) })).json()).toMatchObject({ ok: true, refused: expect.stringContaining("改通用流程") });
  // 改不了的照样读得到它怎么走。
  expect((await t.call("lead", "POST", "/flows/validate", { yaml: yaml("shared", wait) })).json()).toMatchObject({ ok: true, refused: expect.stringContaining("不归你改"), stages: [{ name: "开发" }] });

  expect((await put("lead", "ours", [...wait, { id: "check", name: "验收", by: "owner" }], { space: "team" })).json().stages).toHaveLength(2);
  expect((await t.call("lead", "DELETE", "/flows/ours")).statusCode).toBe(200);
  expect(await ids("lead")).toEqual(["shared"]);
});

it("自定义空间角色勾了“改流程”就能改", async () => {
  await saveRole(t.app, { id: "flow-keeper", name: "管流程的", scope: "space", permissions: ["space.read", "flows.edit"] });
  await createUser(t.app, { id: "keeper", name: "小吴" });
  await addMember(t.app, "team", "keeper", "flow-keeper");
  expect((await put("keeper", "ours", wait, { space: "team" })).statusCode).toBe(200);
  expect((await put("keeper", "theirs", wait, { space: "other" })).statusCode).toBe(403);
});

it("归空间的流程只能用在它和它下面的仓库空间，实例主人也一样", async () => {
  await saveFlow(t.app, yaml("ours", wait, { space: "team" }), "owner");
  const here = await t.item(), repo = await t.item("网页改动", "lin", "team-web"), elsewhere = await t.item("别处的事", "owner", "other");
  expect((await t.call("lin", "POST", `/items/${here}/flow`, { flow: "ours" })).statusCode).toBe(200);
  expect((await t.call("lin", "GET", `/items/${repo}/flow`)).json().suits.map((f: { id: string }) => f.id)).toEqual(["ours"]);
  expect((await t.call("lin", "POST", `/items/${repo}/flow`, { flow: "ours" })).statusCode).toBe(200);
  expect((await t.call("owner", "GET", `/flows?item=${elsewhere}`)).json().flows).toEqual([]);
  await expect(startFlow(t.app, elsewhere, "ours", { actor: "owner", userId: "owner" })).rejects.toThrow("这份流程归「项目 A」");
  // 别的空间的级别也选不到它。
  const level = (id: string) => ({ id, label: id, hint: id, flow: "ours", split: "none" as const, create: [], confirm: "owner" as const, follow: "light" as const });
  await expect(() => saveTracking(t.app, "other", "owner", { tiers: [level("small"), level("big")] })).rejects.toThrow("流程 ours 不存在");
  await saveTracking(t.app, "team", "owner", { tiers: [level("small"), level("big")] });
  await expect(() => saveFlow(t.app, yaml("nowhere", wait, { space: "team", for: { spaces: ["other"] } }), "owner")).rejects.toThrow("哪里都用不上");
});

it("带插件执行动作的，管理者提交以后要实例主人批准才存", async () => {
  const dir = join(t.app.home, "plugins", "stagekit");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: stagekit\nname: 阶段示例\npermissions:\n  flow: { signal: true, run: true, gate: true }\n");
  writeFileSync(join(dir, "server.mjs"), stagePlugin);
  vi.stubEnv("OMEM_PLUGIN_DATA", t.app.home);
  await loadPlugins(t.app, [{ dir: join(t.app.home, "plugins"), source: "data" }]);
  await trustPlugin(t.app, "stagekit", "inprocess");
  try {
    const job = (fail: boolean) => [{ id: "job", name: "跑作业", by: { runner: "stagekit:job", with: { fail } }, tiers: ["normal"] }, { id: "do", name: "开发", by: "wait", needs: [] }];
    const { askId } = (await put("lead", "ours", job(false), { space: "team" })).json();
    const ask = await getAsk(t.app, askId);
    expect(ask.userId).toBe("owner");
    expect(ask.question).toContain("归「项目 A」，小周提交的");
    expect(listFlows(t.app)).toEqual([]);
    expect((await t.call("lead", "GET", "/flows")).json().drafts).toMatchObject([{ askId, yours: false, id: "ours" }]);
    await expect(answerAsk(t.app, askId, { choice: 0, by: "lead" })).rejects.toThrow();
    await answerAsk(t.app, askId, { choice: 0, by: "owner" });
    expect(await runnerApproved(t.app, listFlows(t.app)[0].definition!)).toBe(true);
    // 主人只是批准，写的人还是提交的小周。
    expect(await flowEditedBy(t.app, listFlows(t.app)[0].definition!)).toBe("lead");
    // 每改一次动作都要再批。
    expect((await put("lead", "ours", job(true), { space: "team" })).json().askId).toEqual(expect.any(String));
  } finally { forgetPlugin("stagekit"); vi.unstubAllEnvs(); }
});

it("管理者能让助理起草自己空间的流程，卡发给他自己", async () => {
  const ctx = (userId: string) => ({ app: t.app, userId, runId: null, role: "assistant" as const, actor: "agent" as const, spaceId: "team", spaces: null, tools: null });
  expect((await callTool(ctx("lin"), "save_flow", { yaml: yaml("ours", wait, { space: "team" }) })).isError).toBe(true);
  expect((await callTool(ctx("lead"), "save_flow", { yaml: yaml("shared", wait) })).isError).toBe(true);
  const said = await callTool(ctx("lead"), "save_flow", { yaml: yaml("ours", wait, { space: "team" }) });
  const id = /ask\w+/.exec(said.text)![0];
  expect(await getAsk(t.app, id)).toMatchObject({ userId: "lead", question: expect.stringContaining("归「项目 A」") });
  await answerAsk(t.app, id, { choice: 0, by: "lead" });
  expect(listFlows(t.app).map((f) => f.id)).toEqual(["ours"]);
  await saveRole(t.app, { id: "templates", name: "模板管理", scope: "global", permissions: ["flows.templates"] });
  await createUser(t.app, { id: "writer", name: "小何", role: "templates" });
  const general = await callTool(ctx("writer"), "save_flow", { yaml: yaml("general", wait) });
  expect(general.isError, general.text).toBe(false);
  await answerAsk(t.app, /ask\w+/.exec(general.text)![0], { choice: 0, by: "writer" });
  expect(listFlows(t.app).map(f => f.id)).toContain("general");
  expect((await callTool(ctx("writer"), "save_flow", { yaml: yaml("team-only", wait, { space: "team" }) })).isError).toBe(true);
});

it("从通用流程复制一份，模板后来改了什么看得出来，两份各改各的", async () => {
  const template = (name: string) => `# 团队都用的\nid: delivery-x\nname: 交付\nfor: { spaces: [team, other] }\nstages:\n  - { id: do, name: ${name}, by: wait }\n`;
  await saveFlow(t.app, template("开发"), "owner");
  expect((await t.call("lin", "POST", "/flows/delivery-x/copy", { space: "team", id: "ours", name: "我们的" })).statusCode).toBe(403);
  expect((await t.call("lead", "POST", "/flows/delivery-x/copy", { space: "other", id: "ours", name: "我们的" })).statusCode).toBe(403);
  expect((await t.call("lead", "POST", "/flows/delivery-x/copy", { space: "team", id: "ours", name: "我们的" })).json()).toMatchObject({ id: "ours", name: "我们的", space: "team", from: { flow: "delivery-x" } });
  const raw = listFlows(t.app).find((f) => f.id === "ours")!.raw;
  expect(raw).toContain("# 团队都用的");
  expect(YAML.parse(raw).for).toBeUndefined();
  expect((await t.call("lead", "POST", "/flows/delivery-x/copy", { space: "team", id: "ours", name: "再来" })).statusCode).toBe(409);
  expect((await t.call("lead", "POST", "/flows/ours/copy", { space: "team", id: "ours-2", name: "再来" })).statusCode).toBe(400);

  const source = async () => (await t.call("lin", "GET", "/flows/ours/source")).json().source;
  expect(await source()).toMatchObject({ flow: "delivery-x", name: "交付", changed: false });
  await saveFlow(t.app, template("开发和自测"), "owner");
  expect(await source()).toMatchObject({ changed: true, before: template("开发"), after: template("开发和自测") });
  expect(listFlows(t.app).find((f) => f.id === "ours")!.raw).toBe(raw);
  expect((await t.call("lin", "GET", "/flows/delivery-x/source")).json().source).toBeNull();

  // 打包给别处用时不带这里的空间和来源。
  const pack = await packPlugin(t.app, { id: "shoppack", name: "示例", agents: [], flows: ["ours"], out: join(t.app.home, "out", "shoppack") });
  expect(YAML.parse(readFileSync(join(pack.dir, "flows", "ours.yaml"), "utf8"))).toEqual({ id: "ours", name: "我们的", stages: [{ id: "do", name: "开发", by: "wait" }] });

  // 没写适用范围的、只写了事项类型的都照样能复制。
  await saveFlow(t.app, yaml("plain", wait), "owner");
  await saveFlow(t.app, yaml("todos", wait, { for: { kinds: ["todo"], spaces: ["team"] } }), "owner");
  expect((await t.call("lead", "POST", "/flows/plain/copy", { space: "team", id: "plain-2", name: "照抄" })).json()).toMatchObject({ id: "plain-2", space: "team" });
  expect((await t.call("lead", "POST", "/flows/todos/copy", { space: "team", id: "todos-2", name: "照抄" })).json().for).toEqual({ kinds: ["todo"] });
});
