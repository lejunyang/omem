import { seqMap } from "../../../../src/core/seq.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, dbLater } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import type { Tier } from "../../../../src/context/items/tracking/schema.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { __testHandlers, addRunEvent, createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, resolveThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { BUILD, installDemo, RELEASE, removeDemo, STORY } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";
import { yaml } from "../team/team-fixture.ts";

const tier = (id: string, label: string, rest: Partial<Tier> = {}): Tier => ({ id, label, hint: label, flow: "tweak", split: "none", create: [STORY, BUILD], confirm: "requester", follow: "light", ...rest });
export const TIERS = [tier("tweak", "小改动"), tier("normal", "常规需求", { confirm: "both", create: [STORY] }), tier("lead", "负责人定", { confirm: "owner", create: [STORY] }), tier("none", "只记着", { create: [], flow: "plain" })];
/** 建需求单 → 开发 → 建开发单 → 等发布。 */
export const TWEAK = [
  { id: "story", name: "建需求单", by: { object: STORY, create: true }, done: { object: STORY, status: ["active", "online"] } },
  { id: "code", name: "开发", by: "owner", done: "confirm" },
  { id: "build", name: "建开发单", needs: ["story"], by: { object: BUILD, create: true } },
  { id: "release", name: "上线", needs: ["code"], by: { object: RELEASE } },
];

/** 项目 A：小王提需求，小林做，两人都看得到这个空间的事项。实例主人是 owner。`follows`：示例系统声明往下跟哪几种单子。 */
export async function setup(opts: { follows?: boolean; enablePmo?: boolean } = {}) {
  const app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  await installDemo(app, opts);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await saveRole(app, { id: "teammate", name: "组员", scope: "space", permissions: ["space.read", "source.write", "memory.write", "items.view", "work.view"] });
  for (const [id, name] of [["wang", "小王"], ["lin", "小林"]] as const) { await createUser(app, { id, name, email: `${id}@example.com` }); await addMember(app, "team", id, "teammate"); }
  await saveFlow(app, yaml("tweak", TWEAK), "owner");
  await saveFlow(app, yaml("plain", [{ id: "do", name: "做", by: "owner", done: "confirm" }]), "owner");
  await saveTracking(app, "team", "owner", { tiers: TIERS, ...(opts.enablePmo !== false ? { pmo: { mode: "assist" as const, tickets: true } } : {}) });
  return app;
}
export async function teardown(app: App) {
  removeDemo();
  await new Promise<void>((r) => setImmediate(r));
  app.db.close();
  closeVault(app.home);
}

let seq = 0;
/** `user` 在需求群里 @ 机器人说了一句，助手这一轮用 propose_request。`meta` 改写消息的来历（例如没 @ 的旁听）。 */
export async function requestTurn(app: App, user: string, meta: Record<string, unknown> = {}, chat = "oc_req") {
  const [chatId, topicId] = chat.split("#");
  const { thread } = await resolveThread(app, { channel: "lark", chatId, topicId, isGroup: true, title: "需求群", spaceId: "team", userId: user });
  await updateThread(app, thread.id, { settings: { ...thread.settings, group: true } });
  const id = await addMessage(app, thread.id, "user", "列表页加个导出按钮，下周三前要", null, { externalId: `om_${++seq}`, ...(thread.userId !== user && { userId: user }), ...meta });
  const r = await createRun(app, { kind: "ask", spaceId: "team", title: "一轮", userId: user, input: { conversationId: thread.id, messageIds: [id], userId: user } });
  return { app, runId: r.id, spaceId: "team", spaces: ["team"], writable: ["team"], tools: null, actor: "agent" as const, role: "assistant" as const, userId: user };
}

export async function propose(app: App, user: string, args: Record<string, unknown> = {}, meta: Record<string, unknown> = {}, chat = "oc_req") {
  const ctx = await requestTurn(app, user, meta, chat);
  const seen = await callTool(ctx, "preview_request", { purpose: "delivery", quote: "列表页加个导出按钮", title: "列表页加导出按钮", detail: "列表页右上角加一个导出按钮，导出当前筛选的结果", done: "点了能下载到 CSV，列和页面一致", due: "2026-12-30", tier: "tweak", ...args });
  const preview = /preview 填 (\w+)/.exec(seen.text)?.[1];
  return preview ? callTool(ctx, "propose_request", { preview }) : seen;
}

export const pending = async (app: App, handler: string, user?: string) => seqMap(await all<{ id: string }>(app.db, `select id from asks where status='pending' and json_extract(context,'$.handler')=? ${user ? "and user_id=?" : ""} order by created_at,rowid`, handler, ...(user ? [user] : [])), (r) => getAsk(app, r.id));
export const card = async (app: App, handler = "request-accept", user?: string) => { const found = await pending(app, handler, user); if (found.length !== 1) throw new Error(`${handler} 有 ${found.length} 张`); return found[0]; };
/** 卡片上原样的值，改几个再提交。 */
export const filled = (ask: Awaited<ReturnType<typeof getAsk>>, patch: Record<string, unknown> = {}) => ({ ...Object.fromEntries((ask.ui?.fields ?? []).flatMap((f) => "default" in f && f.default !== undefined ? [[f.id, f.default]] : [])), ...patch });
export const submit = (app: App, ask: Awaited<ReturnType<typeof getAsk>>, patch: Record<string, unknown> = {}, by = ask.userId) => answerAsk(app, ask.id, { value: filled(ask, patch), by });

/** 把排着的“受理以后”的运行都跑完，和工作进程里一样，一次一个。返回跑了几次。 */
export async function work(app: App) {
  for (let n = 0; ; n++) {
    const next = await one<{ id: string }>(app.db, "select id from runs where kind='flows-request' and status='queued' order by created_at,rowid limit 1");
    if (!next) return n;
    await execute(app, next.id);
  }
}
export async function execute(app: App, id: string) {
  await run(app.db, "update runs set status='running' where id=?", id);
  const out = await __testHandlers.get("flows-request")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: (data) => setRunOutput(app, id, data) });
  await run(app.db, "update runs set status='done',output=? where id=?", JSON.stringify(out ?? {}), id);
}
export const items = (app: App) => all<{ id: string; title: string; user_id: string; tier: string }>(app.db, "select id,title,user_id,tier from items where space_id='team' order by created_at,rowid");
export const tickets = (app: App) => all<{ kind: string; state: string; user_id: string; object_id: string | null }>(app.db, "select kind,state,user_id,object_id from item_tickets order by kind");
