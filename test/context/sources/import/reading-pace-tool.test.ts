import { afterAll, afterEach, expect, it, vi } from "vitest";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { setAttention, setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { activeReadingPace } from "../../../../src/context/sources/intake/reading-pace.ts";
import { scheduleIngest } from "../../../../src/context/sources/jobs/ingest.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { seedBuiltinSkills } from "../../../../src/kernel/agent/prompt/specs.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
const spaceId = "team";
await createSpace(app, { id: spaceId, name: "项目 A" });
await createUser(app, { id: "lin", name: "小林" });
await addMember(app, spaceId, "lin", "reader");
const server = await startServer(app, { port: 0, quiet: true });
const headers = { authorization: `Bearer ${await createApiToken(app, "lin", "test")}` };
const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath });
const assistant = await prepareRun(app, { actor: { role: "assistant" }, userId: "lin", spaceId, spaces: [spaceId], runId: null, profile });
const ctx = (await toolContextForToken(app, assistant.token))!;
const pace = { tier: "follow", reason: "项目 A 本周上线" };
const chat = async (id: string) => (await appendToSource(app, { spaceId, kind: "chat", uri: `lark:${id}`, title: "项目 A", lines: ["周五上线"] })).id;
const put = (id: string, payload: object) => server.inject({ method: "PUT", url: `/api/sources/${id}/attention`, headers, payload });
const detail = async (id: string) => (await server.inject({ url: `/api/sources/${id}`, headers })).json().readingTier;
const adjust = (source: string, args: object, caller = ctx) => callTool(caller, "set_reading_pace", { source, ...args });
const audits = async (id: string) => (await auditLog(app)).filter(e => e.target === id && e.action.startsWith("reading-pace."));
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await revokeToolToken(assistant.token); await server.close(); app.db.close(); });

it("按会话 id 加快已经在等的批次，按材料 id 取消，排期和审计都随之更新", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const id = await chat("oc_next");
  const job = (await scheduleIngest(app, spaceId, [id]))!;
  const due = async () => Date.parse((await one<{ at: string }>(app.db, "select not_before as at from runs where id=?", job.id))!.at);
  const original = await due();
  expect((await adjust("oc_next", pace)).isError).toBe(false);
  expect(await due()).toBe(Date.now() + 10 * 60_000);
  expect((await getRun(app, job.id)).input.readingTiers).toMatchObject({ [id]: { mode: "temporary", ...pace } });
  expect(await detail(id)).toMatchObject({ ...pace, temporary: {
    ...pace, condition: null, expiresAt: new Date(Date.now() + 86400_000).toISOString(), userId: "lin", runId: null,
  } });
  expect((await adjust(id, { clear: true })).isError).toBe(false);
  expect(await due()).toBe(original);
  expect(await detail(id)).toMatchObject({ tier: "digest", temporary: null });
  expect(await audits(id)).toMatchObject([{ action: "reading-pace.clear", actor: "lin" }, { action: "reading-pace.set", actor: "lin" }]);
});

it("精读只在本轮读到聊天时获得调档工具和说明", async () => {
  const id = await chat("oc_judge");
  const doc = await upsertSource(app, { spaceId, kind: "doc", uri: "doc:a", title: "项目 A", text: "周五上线" });
  for (const chats of [false, true]) {
    const job = await createRun(app, { kind: "ingest", title: "精读", userId: "owner", spaceId,
      input: { sourceIds: chats ? [doc.id, id] : [doc.id] } });
    const prepared = await prepareRun(app, { actor: { role: "ingest" }, userId: "owner", spaceId, runId: job.id, profile, scene: { chat: false, kind: "ingest" } });
    try {
      expect(prepared.tools.has("set_reading_pace")).toBe(chats);
      expect(prepared.system.includes("有苗头")).toBe(chats);
    } finally { await revokeToolToken(prepared.token); }
  }
});

it("聊天精读有无待归属材料都沿用原提示词预算", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  const spaceId = "project-a";
  await createSpace(app, { id: spaceId, name: "项目 A" });
  seedBuiltinSkills(app, process.cwd());
  const lessons = "- 偏好：直接回答。\n- 偏好：日期写全。\n- 偏好：列出依据。\n- 经验：先核对版本。";
  const id = (await appendToSource(app, { spaceId, kind: "chat", uri: "lark:oc_a", title: "项目 A", lines: ["周五上线"] })).id;
  const job = await createRun(app, { kind: "ingest", title: "精读", userId: "owner", spaceId, input: { sourceIds: [id] } });
  for (const judging of [false, true]) {
    const prep = await prepareRun(app, { actor: { role: "ingest" }, spaceId, runId: job.id, lessons, profile,
      scene: { chat: false, kind: "ingest" }, denyTools: judging ? [] : ["classify_source", "list_spaces"] });
    await revokeToolToken(prep.token);
    expect(prep.tools.has("set_reading_pace")).toBe(true);
    // 基数含“关联的事项”那一句（精读顺手记事项变化加的 37 个字符）。
    expect.soft(prep.system.length).toBeLessThanOrEqual((judging ? 13861 : 12471) + 64);
  }
  app.db.close();
});

it("精读只能设置和取消本轮真正分到的材料，记下发起人和运行", async () => {
  const id = await chat("oc_here"), omitted = await chat("oc_omitted"), other = await chat("oc_else");
  const job = await createRun(app, { kind: "ingest", title: "精读", userId: "lin", spaceId,
    input: { sourceIds: [id, omitted], readingTiers: { [id]: { tier: "digest" } } } });
  const prepared = await prepareRun(app, { actor: { role: "ingest" }, userId: "lin", spaceId, runId: job.id, profile });
  try {
    const caller = (await toolContextForToken(app, prepared.token))!;
    expect((await adjust("oc_here", pace, caller)).isError).toBe(false);
    expect(await activeReadingPace(app, id)).toMatchObject({ userId: "lin", runId: job.id });
    expect(await audits(id)).toMatchObject([{ actor: "lin", detail: { ...pace, runId: job.id } }]);
    expect((await adjust(omitted, pace, caller)).isError).toBe(true);
    expect((await adjust(other, pace, caller)).isError).toBe(true);
    expect((await adjust("oc_else", { clear: true }, caller)).isError).toBe(true);
    expect(await audits(other)).toHaveLength(0);
  } finally { await revokeToolToken(prepared.token); }
});

it("读者可以临时盯一个条件，详情显示到期时间。改关注级别或固定档位仍需编辑权限", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const id = await chat("oc_watch");
  const readingTemp = { ...pace, condition: "提到上线回滚", hours: 168 };
  expect((await put(id, { readingTemp, level: "focus" })).statusCode).toBe(403);
  expect((await put(id, { readingTemp, readingTier: "normal" })).statusCode).toBe(403);
  expect((await put(id, { readingTemp })).statusCode).toBe(200);
  expect(await detail(id)).toMatchObject({ tier: "digest", temporary: {
    ...pace, condition: readingTemp.condition, expiresAt: new Date(Date.now() + 168 * 3600_000).toISOString(), userId: "lin",
  } });
  expect((await put(id, { readingTemp: null })).json().readingTier.temporary).toBeNull();
  expect((await detail(id)).temporary).toBeNull();
  expect(await audits(id)).toMatchObject([{ action: "reading-pace.clear" }, { action: "reading-pace.set", detail: { condition: readingTemp.condition } }]);
  expect((await put(id, { readingTemp: { ...pace, hours: 2 } })).statusCode).toBe(200);
  expect((await detail(id)).tier).toBe("follow");
  vi.setSystemTime(Date.now() + 2 * 3600_000);
  expect(await detail(id)).toMatchObject({ tier: "digest", temporary: null });
  expect(await audits(id)).toHaveLength(3);
});

it("工具和接口只接受可读的材料，精读的固定档位优先", async () => {
  const id = await chat("oc_read");
  await setReadingTier(app, id, "normal", "owner");
  expect((await adjust(id, pace)).isError).toBe(false);
  expect(await detail(id)).toMatchObject({ tier: "normal", fixed: true, temporary: pace });
  expect((await adjust(id, { clear: true }, { ...ctx, spaces: ["personal-lin"] })).isError).toBe(true);
  await setVisibility(app, id, "restricted", ["owner"]);
  expect((await adjust(id, pace)).isError).toBe(true);
  expect((await adjust("oc_read", { clear: true })).isError).toBe(true);
  expect((await put(id, { readingTemp: null })).statusCode).toBe(403);
  expect(await audits(id)).toHaveLength(1);
});

it("只入库、非聊天、缺理由和超过一周都拒绝", async () => {
  const id = await chat("oc_store");
  const note = await upsertSource(app, { spaceId, kind: "note", uri: "note:a", text: "验收", title: "项目 A" });
  expect((await adjust(note.id, pace)).isError).toBe(true);
  expect((await adjust(id, { tier: "normal" })).isError).toBe(true);
  expect((await adjust(id, { ...pace, hours: 169 })).isError).toBe(true);
  expect((await put(id, { readingTemp: { ...pace, hours: 169 } })).statusCode).toBe(400);
  await setReadingTier(app, id, "store", "owner");
  expect((await adjust(id, pace)).text).toContain("只入库");
  await setReadingTier(app, id, null, "owner");
  await setAttention(app, [id], "ignore", "owner");
  expect((await adjust(id, pace)).text).toContain("只入库");
  expect((await put(id, { readingTemp: pace })).statusCode).toBe(400);
  expect(await activeReadingPace(app, id)).toBeNull();
  expect(await audits(id)).toHaveLength(0);
});
