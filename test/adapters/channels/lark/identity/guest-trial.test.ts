import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { boot } from "../../../../../src/main.ts";
import { startGuestTrial } from "../../../../../src/adapters/channels/lark/bot/guest-trial.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../../src/agents/tools.ts";
import { writePage } from "../../../../../src/context/wiki/store.ts";
import { run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { createApiToken, createUser } from "../../../../../src/core/users.ts";
import { saveAgentSpec } from "../../../../../src/kernel/agent/prompt/specs.ts";
import { getRun, runEvents, waitForRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { visibleRunEvent } from "../../../../../src/kernel/agent/run/run-writes.ts";
import * as runner from "../../../../../src/kernel/agent/run/runner.ts";
import { unfinishedReply } from "../../../../../src/kernel/agent/types.ts";
import { releaseAll } from "../../../../../src/kernel/agent/session/sessions.ts";
import { readyHome } from "../../../../helpers.ts";

const chatId = "oc_ticket", minute = (n: number) => Date.parse("2026-12-01T02:00:00Z") + n * 60_000, iso = (n: number) => new Date(minute(n)).toISOString();
const agent = (id: string, env: Record<string, string> = {}) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", ...env } });
let app: Awaited<ReturnType<typeof boot>>["app"], server: Awaited<ReturnType<typeof boot>>["server"];
const create = vi.fn(async () => ({ code: 0, data: { message_id: "om_sent" } }));

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-trial-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    lark: { ownerOpenId: "ou_owner", appId: "cli_bot" }, sessions: { mergeMs: 0 },
    agents: { default: "fake", profiles: [agent("fake"), agent("side"), agent("leaks", { FAKE_UNFINISHED: '<mcp__omem__run_protected_command">' }), agent("silent", { FAKE_UNFINISHED: "" }), agent("never", { FAKE_UNFINISHED: "", FAKE_UNFINISHED_ALWAYS: "1" })] },
  }));
  ({ app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false }));
  setLarkClient({ im: { message: { create, reply: create } } } as never);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  saveAgentSpec(app, { name: "duty", description: "答疑助手", prompt: "回答值班问题。", tools: ["search", "read_page", "lark_chat_history"], space: "team", guest: { perDay: 1 } }, "user");
  const say = (id: string, n: number, name: string, text: string, kind = "user") => run(app.db,
    "insert into lark_messages(message_id,chat_id,sender_id,sender_name,sender_kind,content,create_ms) values(?,?,?,?,?,?,?)", id, chatId, "ou_" + name, name, kind, text, minute(n));
  await say("om_0", 0, "工单机器人", "新工单：导出失败", "app");
  await say("om_1", 1, "小李", "导出一直失败，编号 1001");
  await say("om_2", 5, "小李", "更正一下，编号是 1002");
  await say("om_3", 30, "小王", "原因找到了，是配额用完");
}, 60_000);
afterAll(async () => { setLarkClient(null); await releaseAll(); await server.close(); });

it("按时间一步步答：每步只看到当时已有的消息，同一个会话接着答，什么都不发", async () => {
  const { id } = await startGuestTrial(app, { spec: "duty", chatId, steps: [{ until: iso(2) }, { until: iso(6), note: "编号变了就重新查。" }] });
  const done = await waitForRun(app, id);
  expect(done.error).toBeNull();
  const { steps } = (await getRun(app, id)).output as unknown as { steps: { until: string; answer: string }[] };
  expect(steps.map(s => s.until)).toEqual([iso(2), iso(6)]);
  expect(steps[0].answer).toContain("编号 1001");
  expect(steps[0].answer).toContain("新工单：导出失败");
  expect(steps[0].answer).not.toContain("1002");
  expect(steps[1].answer).toContain("编号是 1002");
  expect(steps[1].answer).toContain("编号变了就重新查。");
  for (const s of steps) expect(s.answer).not.toContain("配额用完");
  expect(create).not.toHaveBeenCalled();
  // Not a question of the group or of its people: neither their limits nor the usage page count it.
  expect(await getRun(app, id)).toMatchObject({ kind: "lark-guest-trial", input: { senderId: "trial" } });
}, 60_000);

it("命令的参数和输出照别的运行一样记：能看全部空间的人看得到，别的成员只看到这一步的状态", async () => {
  const input = { server: "omem", tool: "run_protected_command", arguments: { command: "sample-cli", args: ["user", "get", "1001"] } };
  const step = { type: "tool" as const, id: "t1", title: "mcp.omem.run_protected_command", input, output: "编号 1001：配额 0", status: "completed" };
  const ran = vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, i) => {
    i.onEvent!(step);
    return { text: "配额用完了。", stopReason: "end_turn", agent: "fake", sessionId: "s1", profileId: "fake", ai: { profile: "fake" } } as never;
  });
  const done = await waitForRun(app, (await startGuestTrial(app, { spec: "duty", chatId, steps: [{ until: iso(2) }] })).id);
  ran.mockRestore();
  expect(done.error).toBeNull();
  const event = (await runEvents(app, done.id)).find(e => e.type === "tool")!;
  expect(event.data).toMatchObject({ title: step.title, input, output: step.output });
  await createUser(app, { id: "ann", name: "小安", role: "member" });
  expect(await visibleRunEvent(app, "owner", event, true)).toEqual(event);
  expect((await visibleRunEvent(app, "ann", event, true)).data).toEqual({ id: "t1", status: "completed" });
}, 60_000);

it("档案设了查数的小助手：同一次运行里并排查，查到的和用时记进这一步，运行的 AI 还是主的那个", async () => {
  saveAgentSpec(app, { name: "duty-pair", description: "答疑助手", prompt: "回答值班问题。", tools: ["search", "list_skills"], space: "team", agent: "fake",
    guest: { lookup: { task: "按编号查配额", ai: { use: ["ai:side"], strict: true } } } }, "user");
  const done = await waitForRun(app, (await startGuestTrial(app, { spec: "duty-pair", chatId, steps: [{ until: iso(2) }] })).id);
  expect(done.error).toBeNull();
  const [step] = (done.output as unknown as { steps: { answer: string; facts: string }[] }).steps;
  expect((await runEvents(app, done.id)).filter(e => e.type === "status" && String((e.data as { text?: string }).text).includes("没有查成"))).toEqual([]);
  expect(step.facts).toContain("按编号查配额");
  expect(step.facts).toContain("编号 1001");
  expect(step.facts).not.toContain("回答值班问题。");
  expect(step.answer).toContain("编号 1001");
  expect(done.ai).toMatchObject({ profile: "fake" });
  const events = await runEvents(app, done.id);
  expect(events.filter(e => e.type === "session").map(e => (e.data as { phase?: string }).phase ?? "main").sort()).toEqual(expect.arrayContaining(["lookup", "main"]));
  expect(create).not.toHaveBeenCalled();
}, 60_000);

it("查到一半就停、把工具调用当文字写出来：接着同一会话写完；一直不写就算没答成，不留半截话", async () => {
  const trial = async (name: string) => {
    saveAgentSpec(app, { name: `duty-${name}`, description: "答疑助手", prompt: "回答值班问题。", tools: ["search"], space: "team", agent: name, guest: {} }, "user");
    return waitForRun(app, (await startGuestTrial(app, { spec: `duty-${name}`, chatId, steps: [{ until: iso(2) }] })).id);
  };
  for (const name of ["leaks", "silent"]) {
    const done = await trial(name);
    expect(done.error).toBeNull();
    const [step] = (done.output as unknown as { steps: { answer: string }[] }).steps;
    expect(step.answer).toContain("上一轮查到一半就停了");
    expect(step.answer).toMatch(/resumed.{0,6}true/);
    expect(step.answer).not.toContain("run_protected_command");
    expect((await runEvents(app, done.id)).some(e => JSON.stringify(e.data).includes("在同一会话里让它接着写完"))).toBe(true);
  }
  const never = await trial("never");
  expect(never.status).toBe("failed");
  expect(never.error).toContain("没有写出答复");
}, 90_000);

it("哪些算没写完", () => {
  const long = "结论：编号 1001 的配额用完了。".repeat(20);
  expect(unfinishedReply(["我先查一下。", ""])).toBe(true);
  expect(unfinishedReply([""])).toBe(true);
  expect(unfinishedReply(["我先查一下。", '<mcp__omem__run_protected_command">'])).toBe(true);
  expect(unfinishedReply(["<invoke name=\"search\">"])).toBe(true);
  // 短答复、写完以后又调了一次工具、写完以后带出一个标签，都算写完了。
  expect(unfinishedReply(["我先查一下。", "无需更新"])).toBe(false);
  expect(unfinishedReply([long, ""])).toBe(false);
  expect(unfinishedReply([`${long}\n<mcp__omem__search>`])).toBe(false);
});

it("步骤要按时间往后、有新的真人发言，只有本人能发起", async () => {
  await expect(() => startGuestTrial(app, { spec: "duty", chatId, steps: [{ until: iso(0) }] })).rejects.toThrow("没有新的真人发言");
  await expect(() => startGuestTrial(app, { spec: "duty", chatId, steps: [{ until: iso(6) }, { until: iso(2) }] })).rejects.toThrow("晚于前一步");
  await expect(() => startGuestTrial(app, { spec: "none", chatId, steps: [{ until: iso(6) }] })).rejects.toThrow();
  await createUser(app, { id: "member", name: "小林" });
  const payload = { spec: "duty", chatId, steps: [{ until: iso(2) }] };
  const headers = { authorization: "Bearer " + await createApiToken(app, "member") };
  expect((await server.inject({ method: "POST", url: "/api/lark/guest-trials", payload, headers })).statusCode).toBe(403);
  const mine = await server.inject({ method: "POST", url: "/api/lark/guest-trials", payload });
  expect(mine.statusCode).toBe(200);
  await waitForRun(app, mine.json().runId);
}, 60_000);

it("回到当时的视角看不到后来才写的页面，改过的页面不给后来的摘要", async () => {
  const page = async (slug: string, title: string, at: string) => {
    await writePage(app, "team", slug, { meta: { title, summary: "导出配额" }, body: `${title}：导出配额用完时在后台加额度。` }, { actor: "user" });
    await run(app.db, "update pages set created_at = ? where id = ?", at, `team/${slug}`);
  };
  await page("cases/old", "旧案例", iso(-60));
  await page("cases/this-one", "这一单的结论", iso(60));
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "team", spaces: ["team"], tools: null, actor: "agent", view: { asOf: iso(2) } })))!;
  const text = async (name: string, args: object) => (await callTool(ctx, name, args)).text;
  const listed = await text("list_pages", {});
  expect(listed).toContain("cases/old");
  expect(listed).not.toContain("cases/this-one");
  expect(await text("read_page", { page: "cases/this-one" })).toContain("提问之后才写的");
  const found = await text("search", { query: "导出配额" });
  expect(found).not.toContain("这一单的结论");
  expect(found).not.toContain("后台加额度");
}, 60_000);
