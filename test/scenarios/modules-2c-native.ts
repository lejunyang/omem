// A separate process per boot: no shared worker or module snapshot; its only output is recorded in-process.
import { seqMap } from "../../src/core/seq.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { App } from "../../src/core/app.ts";
import { one, run } from "../../src/core/db.ts";
import { ensurePersonalSpace } from "../../src/core/spaces.ts";
import { createApiToken, createUser } from "../../src/core/users.ts";
import { upsertItem } from "../../src/context/items/store.ts";
import { remember } from "../../src/context/memory/store.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { writePage } from "../../src/context/wiki/store.ts";
import { createAsk, getAsk } from "../../src/kernel/asks/asks.ts";
import { addNotificationSink, notify, releaseLater } from "../../src/kernel/asks/notify.ts";
import { createRun, getRun, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../src/kernel/agent/session/sessions.ts";
import { moduleSwitch, modules, resolveDisabled, syncModules } from "../../src/kernel/modules/host.ts";
import { listSchedules } from "../../src/kernel/runs/scheduler.ts";
import { boot } from "../../src/main.ts";
import { loops, work } from "./modules-2c-cases.ts";

const [home, phase, ...disabled] = process.argv.slice(2);
assert(home && (phase === "off" || phase === "on"));
const fetches: string[] = [];
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  fetches.push(url.hostname);
  throw Error("2c 夹具禁止外部网络");
};
const title = "2c 私有夹具事项";
const fixturePath = join(home, "fixtures.json");
const inFuture = () => new Date(Date.now() + 3600_000).toISOString();
async function seed() {
  const app = await App.open(home);
  syncModules({ modules: { disabled: ["lark"] } });
  try {
    await ensurePersonalSpace(app);
    const member = await createUser(app, { id: "demo-member", name: "夹具成员", role: "member" });
    const memberToken = await createApiToken(app, member.id);
    const item = await upsertItem(app, undefined, { title, spaceId: "personal" }, "user");
    const memory = await remember(app, { kind: "fact", subject: "2c 私有夹具记忆", content: "每周核验退款状态。", createdBy: "user", spaceId: "personal" });
    const source = (await upsertSource(app, { spaceId: "personal", kind: "note", uri: "fixture:2c", title: "私有材料", text: "夹具来源正文" })).id;
    await writePage(app, "personal", "guide/fixture-2c", { meta: { title: "2c 私有夹具 Wiki", kind: "guide" }, body: "保留 Wiki 历史。" }, { actor: "user", commit: false });
    const ordinary = await createAsk(app, { userId: "owner", kind: "question", question: "通用的旧提问", options: [{ label: "保留" }], runId: null, conversationId: null, context: { noCard: true } });
    const old = Object.fromEntries(await seqMap(loops, async id => {
      const job = await createRun(app, { ...work[id], title: "旧环节 " + id, userId: "owner", spaceId: "personal", notBefore: inFuture() });
      // An interrupted disabled task and future tasks must all be retired at boot, not left until due.
      if (id === "mentions") await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), job.id);
      return [id, job.id];
    }));
    const draft = await createAsk(app, { userId: "owner", kind: "question", question: "失效的提及草稿", options: [{ label: "发" }],
      runId: old.mentions, conversationId: null, context: { handler: "mention-reply", notificationOnly: true } });
    const held = await notify(app, { userId: "owner", runId: old.mentions, title: "旧草稿不要外送", body: "合成旧草稿", replyDraft: "合成内容" }, { push: false });
    const saved = { item: item.id, memory: memory.id, source, memberToken, old, ordinary: ordinary.id, draft: draft.id, held: held.id };
    writeFileSync(fixturePath, JSON.stringify(saved));
    return saved;
  } finally { app.db.close(); }
}
const s = phase === "off" ? await seed() : JSON.parse(readFileSync(fixturePath, "utf8")) as Awaited<ReturnType<typeof seed>>;
const sent: { title: string; userId: string }[] = [];
const stopSink = addNotificationSink(n => { sent.push({ title: n.title, userId: n.userId }); });
const { app, server } = await boot(home, { port: 0, host: "127.0.0.1", quiet: true, background: false });

try {
  const off = resolveDisabled(modules(), ["lark", ...disabled]).off;
  assert.deepEqual(moduleSwitch().off.map(x => x.id).sort(), [...off.keys()].sort());
  if (disabled.includes("rules") && !disabled.includes("situations")) assert.equal(off.get("situations")?.because, "rules");
  const schedules = (await listSchedules(app)).map(s => s.id);
  assert(schedules.includes("heartbeat"));
  assert.equal(schedules.includes("brief"), !off.has("supervise"));
  assert.equal(schedules.includes("weekly-report"), !off.has("supervise"));
  const request = async (url: string, opts: { member?: boolean; data?: unknown } = {}) => {
    return server.inject({ url, method: opts.data ? "POST" : "GET",
      headers: { authorization: "Bearer " + (opts.member ? s.memberToken : "r3-fixture-only") },
      ...(opts.data ? { payload: opts.data as object } : {}) });
  };
  for (const [id, url] of [["flows", "/api/flows"], ["rules", "/api/rules"], ["intake", "/api/listen"], ["mentions", "/api/mentions"]] as const) {
    assert.equal((await request(url)).statusCode, off.has(id) ? 404 : 200, url);
  }
  for (const id of loops) {
    const old = await getRun(app, s.old[id]);
    const gone: boolean = phase === "on" || off.has(id);
    assert.equal(old.status, gone ? "cancelled" : "queued", id + ": " + JSON.stringify(old.error));
    if (gone) assert.match(old.error ?? "", new RegExp("模块 " + id + " 已关闭"));
    const history = await request("/api/runs/" + old.id);
    assert.equal(history.statusCode, 200, "本人可查旧运行：" + id);
    assert.match(history.body, /旧环节/);
    assert([403, 404].includes((await request("/api/runs/" + old.id, { member: true })).statusCode), "成员不能读他人旧运行：" + id);
  }
  for (const [url, content] of [
    ["/api/items/" + s.item, title], ["/api/memories/" + s.memory, "2c 私有夹具记忆"],
    ["/api/wiki/personal/page/guide/fixture-2c", "保留 Wiki 历史。"], ["/api/sources/" + s.source, "私有材料"],
  ]) {
    const allowed = await request(url);
    assert.equal(allowed.statusCode, 200, url + ": " + allowed.body);
    assert(allowed.body.includes(content), url);
    assert([403, 404].includes((await request(url, { member: true })).statusCode), url + " 不能扩大成员权限");
  }

  assert.notEqual((await getAsk(app, s.draft)).status, "pending");
  const context = JSON.parse((await one<{ context: string }>(app.db, "select context from notifications where id=?", s.held))!.context);
  assert.equal(context.replyDraft, undefined);
  assert.match(context.quiet, /已关闭/);
  await releaseLater(app, new Date(), { now: true });

  // A normal decision survives; first verify actual HTTP cannot answer it as an unrelated member.
  if (phase === "off") {
    assert([403, 404].includes((await request("/api/asks/" + s.ordinary + "/answer", { member: true, data: { choice: 0 } })).statusCode));
    assert.equal((await getAsk(app, s.ordinary)).status, "pending");
    assert.equal((await request("/api/asks/" + s.ordinary + "/answer", { data: { choice: 0 } })).statusCode, 200);
  }
  assert.equal((await getAsk(app, s.ordinary)).status, "answered");

  await notify(app, { userId: "owner", title: "普通通知夹具", body: "合成", urgency: "urgent" });
  const msg = "2c 普通会话仍可完成";
  const posted = await request("/api/ask", { data: { text: msg, space: "personal" } });
  assert.equal(posted.statusCode, 200, posted.body);
  const job = await waitForRun(app, posted.json().runId);
  assert.equal(job.status, "done", job.error ?? "");
  assert(JSON.stringify(job.output).includes(msg), JSON.stringify(job.output));
  for (let i = 0; i < 50 && !sent.some(n => n.title === "普通通知夹具"); i++) await wait(20);
  assert(sent.some(n => n.title === "普通通知夹具" && n.userId === "owner"), JSON.stringify(sent));
  assert(!sent.some(n => n.title === "旧草稿不要外送"));
  assert.deepEqual(fetches, []);
  console.log("2c 完成 " + phase);
} finally {
  stopSink();
  stopWorker();
  await releaseAll();
  await server.close();
  app.db.close();
}
process.exit(0);
