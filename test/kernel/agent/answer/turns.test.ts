import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run, dbLater } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser } from "../../../../src/core/users.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import * as acp from "../../../../src/kernel/agent/acp/acp.ts";
import type { AcpHandle, AcpOpenOptions } from "../../../../src/kernel/agent/acp/types.ts";
import { saveChatAnswers, saveAnswerPreference } from "../../../../src/kernel/agent/answer/choose.ts";
import { deleteAnswer, saveAnswer } from "../../../../src/kernel/agent/answer/files.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, addRunEvent, createRun, getRun, setRunOutput, type RunContext } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll, threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, getThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { dispatchRuleEvent } from "../../../../src/loops/rules/engine.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { fireWake } from "../../../../src/loops/supervise/wakes.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../helpers.ts";

// 只替换模型这一层：选择、拼提示词、会话状态都走生产代码。
type Seen = { system: string; message: string };
let app: App;
let seen: Seen[];

beforeEach(async () => {
  app = await testApp();
  seen = [];
  Object.assign(app, { baseUrl: "http://127.0.0.1:1" });
  app.config.agents.restartHold.enabled = false;
  app.config.agents.ownSandbox.mode = "off";
  app.config.agents.routing.automatic = false;
  app.config.sessions.liveMinutes = 5;
  app.config.sessions.maxLive = 2;
  app.config.embeddings.provider = "none";
  app.config.agents.default = "demo";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "demo", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] })];
  vi.spyOn(acp, "openAcp").mockImplementation(async (_profile, options: AcpOpenOptions) => {
    let alive = true;
    const handle: AcpHandle = {
      sessionId: options.resumeSessionId ?? "demo-session", agent: "fake-agent", resumed: !!options.resumeSessionId,
      system: false, alive: () => alive, close: () => { alive = false; }, discard: async () => {}, steer: async () => "unsupported",
      prompt: async () => ({ text: "演示回答。", agent: "fake-agent", stopReason: "end_turn" }),
    };
    return handle;
  });
  vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, _profile, request) => {
    seen.push({ system: request.system ?? "", message: request.prompt });
    return { text: "演示回答。", agent: "fake-agent", stopReason: "end_turn" };
  });
  await createUser(app, { id: "xiaolin", name: "小林", role: "member" });
  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
});
afterEach(async () => {
  await releaseAll();
  vi.restoreAllMocks();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return new Promise<void>(done => setImmediate(done));
});

async function contextOf(id: string): Promise<RunContext> {
  await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), id);
  return { app, run: await getRun(app, id), signal: new AbortController().signal,
    event: (type, data) => dbLater(async () => {
      if (type === "prompt") { const { texts } = data as { texts: { system?: string; message: string } }; seen.push({ system: texts.system ?? "", message: texts.message }); }
      await addRunEvent(app, id, type, data);
    }), output: data => setRunOutput(app, id, data) };
}
const finish = (id: string) => run(app.db, "update runs set status='done',finished_at=? where id=?", new Date().toISOString(), id);
/** 运行页上那一句：选了哪两份、为什么。 */
const chosen = async (id: string) => (await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='status' order by seq", id))
  .map(e => JSON.parse(e.data) as { text: string; answer?: { template: string; audiences: string[] } }).filter(e => e.answer);

async function thread(userId = "owner", group = false, spec?: string) {
  return createThread(app, { userId, spaceId: group ? "project" : "personal", channel: group ? "lark" : "web", title: "项目 A", ...(group ? { key: "oc_project#om_topic" } : {}),
    settings: { profile: "demo", ...(group ? { group: true } : {}), ...(spec ? { spec } : {}) } });
}
/** 会话里的一轮；`openId` 是没有 omem 账号的同事。 */
async function turn(threadId: string, text: string, who: { userId: string; openId?: string }, input: Record<string, unknown> = {}) {
  const id = await addMessage(app, threadId, "user", text, null, { userId: who.userId, ...(who.openId ? { asker: "同事", larkSenderId: who.openId } : {}) });
  const r = await createRun(app, { userId: who.userId, kind: "ask", title: text, spaceId: (await getThread(app, threadId)).spaceId, lane: threadId, input: { conversationId: threadId, messageIds: [id], ...input } });
  await threadTurn(await contextOf(r.id), threadId, (await threadMessages(app, threadId, { limit: 50 })).filter(m => m.id === id), who.userId);
  await finish(r.id);
  return { runId: r.id, ...seen.at(-1)! };
}

/** 共享画像里记着这几个人的角色；他们最近都在群里说过话。 */
async function people(roles: Record<string, string>) {
  const names = Object.keys(roles);
  const { id } = await upsertSource(app, { spaceId: "project", kind: "chat", uri: "lark:oc_project", title: "项目 A", text: names.map(name => `${name}：收到`).join("\n") });
  for (const [i, name] of names.entries()) {
    await run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values(?,'oc_project',?,?,?,'user',?,'x',?)`,
      `om_${i}`, id, i + 1, `ou_${i}`, name, Date.now());
    await writeProfileFact(app, { subject: `person:ou_${i}`, aspect: "role", text: roles[name], refs: [`src:${id}#L${i + 1}-L${i + 1}`] }, { userId: "owner", by: "ingest", runId: null });
  }
}

const OPS = "# 写给谁看：产品运营", DEV = "# 写给谁看：研发";

describe("对话里的回答方式", () => {
  it("没有任何设置时：成员按产品运营，主人按研发，都用“问答”模板", async () => {
    const member = await turn((await thread("xiaolin")).id, "退款多久到账？", { userId: "xiaolin" });
    expect(member.system).toContain("## 消息模板：问答");
    expect(member.message).toContain(OPS);
    expect(member.message.indexOf(OPS)).toBeLessThan(member.message.lastIndexOf("退款多久到账？"));
    expect(await chosen(member.runId)).toEqual([{ text: "回答方式：按“问答”写（默认），给产品运营看（默认）", answer: { template: "answer", audiences: ["product-ops"] } }].map(e => expect.objectContaining(e)));
    const owner = await turn((await thread()).id, "退款多久到账？", { userId: "owner" });
    expect(owner.system).toContain("## 消息模板：问答");
    expect(owner.message).toContain(DEV);
    expect(owner.message).not.toContain(OPS);
  });

  it("群里没有账号的产品经理提问按产品运营；同一话题换成研发问就换，再问一句不重复正文", async () => {
    await people({ 小王: "项目 A 的产品经理", 小陈: "退款接口的后端" });
    const t = await thread("owner", true);
    const pm = { userId: "owner", openId: "ou_0" }, backend = { userId: "owner", openId: "ou_1" };
    const first = await turn(t.id, "报名什么时候截止？", pm);
    expect(first.message).toContain(OPS);
    expect((await chosen(first.runId))[0].text).toContain("共享画像里的角色");
    const second = await turn(t.id, "截止时间存在哪个字段？", backend);
    expect(second.message).toContain(DEV);
    expect(second.message).not.toContain(OPS);
    const third = await turn(t.id, "改了要不要发布？", backend);
    expect(third.message).toContain("写给谁看：研发，和上一轮一样");
    expect(third.message).not.toContain(DEV);
  });

  it("自己在账号页选的和补的要求先算；群里只选了一种时盖过画像", async () => {
    await people({ 小王: "项目 A 的产品经理" });
    await saveChatAnswers(app, "oc_project", "owner", ["qa"]);
    const colleague = await turn((await thread("owner", true)).id, "这个按钮点不动", { userId: "owner", openId: "ou_0" });
    expect(colleague.message).toContain("# 写给谁看：测试");
    await saveAnswerPreference(app, "xiaolin", { audience: "manager", extra: "不要用英文缩写" });
    const own = await turn((await thread("xiaolin")).id, "这周能上吗？", { userId: "xiaolin" });
    expect(own.message).toContain("# 写给谁看：管理者");
    expect(own.message).toContain("不要用英文缩写");
  });

  it("会话开着时改了模板的内容，下一轮把新的给出来", async () => {
    const t = await thread();
    await turn(t.id, "第一句", { userId: "owner" });
    saveAnswer(app, "templates", "answer", { name: "问答", description: "短一点", first: "直接回答", fold: [], limits: {}, checks: [], body: "只写三句话。" });
    // 折叠里怎么排是各份模板共用的；没有要折叠的就不讲。
    expect(seen.at(-1)!.system).toContain("一类一个加粗小标题");
    const next = await turn(t.id, "第二句", { userId: "owner" });
    expect(next.message).not.toContain("一类一个加粗小标题");
    expect(next.message).toContain("消息模板换了");
    expect(next.message).toContain("只写三句话。");
    expect((await turn(t.id, "第三句", { userId: "owner" })).message).not.toContain("只写三句话。");
  });
});

describe("规则触发的 Agent", () => {
  const save = (template: string | undefined, spec: string) => saveRule(app, {
    name: "报警处理", description: "有报警就查", enabled: true, trigger: { event: "message" }, conditions: { field: "chat.id", op: "equals", value: "oc_project" },
    actions: [{ type: "agent", spec, task: "查一下这条报警", reply: "auto", ...(template ? { template } : {}) }],
  } as never, "user", "owner");
  const alarm = (n = 1) => ({ key: `lark:om_alarm_${n}`, kind: "message", at: new Date().toISOString(), chat: { id: "oc_project", name: "项目 A 报警群", kind: "group" }, sender: { name: "发布系统", kind: "bot" },
    message: { id: `om_alarm_${n}`, text: "发票接口超时", type: "text", mentionsOwner: false, mentionsBot: false, topicId: null }, via: "capture" }) as never;
  async function fired(n = 1) {
    await dispatchRuleEvent(app, alarm(n));
    for (const { id } of await all<{ id: string }>(app.db, "select id from runs where kind='rule-fire' and status='queued'")) { const ctx = await contextOf(id); await __testHandlers.get("rule-fire")!(ctx); await finish(id); }
    const { id } = (await all<{ id: string }>(app.db, "select id from runs where kind='agent' order by created_at desc, rowid desc limit 1"))[0];
    await __testHandlers.get("agent")!(await contextOf(id));
    return { runId: id, ...seen.at(-1)! };
  }

  it("规则选的模板盖过档案选的；它设的唤醒醒来还按规则选的", async () => {
    saveAgentSpec(app, { name: "checker", description: "查报警", prompt: "查原因。", tools: ["search"], template: "investigation" } as never, "user");
    await save("alert", "checker");
    const r = await fired();
    expect(r.system).toContain("## 消息模板：报警通报");
    expect(r.system).not.toContain("## 消息模板：调查结论");
    expect((await chosen(r.runId))[0].text).toContain("规则「报警处理」选的");

    const t = await thread("owner", true);
    const out = await fireWake(app, { note: "再看一眼报警有没有恢复", target: { conversationId: t.id }, setBy: { runId: r.runId, agent: "checker" }, setAt: new Date().toISOString() });
    const woken = await getRun(app, out.runId!);
    expect(woken.input.template).toBe("alert");
    await threadTurn(await contextOf(woken.id), t.id, (await threadMessages(app, t.id, { limit: 5 })).slice(-1), "owner");
    expect(seen.at(-1)!.system).toContain("## 消息模板：报警通报");
  });

  it("没选时按档案的，档案也没选就是“问答”", async () => {
    saveAgentSpec(app, { name: "checker", description: "查报警", prompt: "查原因。", tools: ["search"], template: "investigation" } as never, "user");
    await save(undefined, "checker");
    expect((await fired()).system).toContain("## 消息模板：调查结论");
    saveAgentSpec(app, { name: "checker", template: "" } as never, "user");
    expect((await fired(2)).system).toContain("## 消息模板：问答");
  });

  it("主动发到群里：开头给最不懂技术的，研发另折叠一段；群里没人认得出就按默认", async () => {
    await save("alert", "assistant");
    const plain = await fired();
    expect(plain.message).toContain(OPS);
    expect(plain.message).not.toContain("折叠的那一段");
    await people({ 小王: "项目 A 的产品经理", 小陈: "退款接口的后端" });
    const both = await fired(2);
    expect(both.message).toContain(OPS);
    expect(both.message).toContain("开头和正文按“产品运营”写");
    expect(both.message.indexOf("## 研发（折叠的那一段）")).toBeGreaterThan(both.message.indexOf("## 产品运营"));
    expect((await chosen(both.runId))[0]).toMatchObject({ answer: { template: "alert", audiences: ["product-ops", "dev"] } });
  });

  it("保存时模板要存在；存好以后被删掉，运行时退回档案或默认并说明", async () => {
    await expect(() => save("no-such", "assistant")).rejects.toThrow(/没有这份消息模板：no-such/);
    saveAnswer(app, "templates", "weekly-note", { name: "周报", description: "周报", first: "本周结论", fold: [], limits: {}, checks: [], body: "写本周结论。" });
    const rule = await save("weekly-note", "assistant");
    deleteAnswer(app, "templates", "weekly-note");
    const r = await fired();
    expect(r.system).toContain("## 消息模板：问答");
    expect((await chosen(r.runId))[0].text).toContain("weekly-note 已经不在了");
    // 别的改动不受影响：停用一条模板已经不在的规则。
    expect((await saveRule(app, { ...rule, enabled: false } as never, "user", "owner")).enabled).toBe(false);
  });
});

describe("文档模板", () => {
  const weekly = (body = "先写结论，再写下周要做什么。") => saveAnswer(app, "templates", "weekly", { name: "周报", for: "document", first: "这周定了什么", checks: ["写了谁做吗"], check: "revise", body });
  const design = () => saveAnswer(app, "templates", "design-note", { name: "方案说明", for: "document", first: "要改什么", body: "按背景、做法、风险写。" });
  const DOC = "## 文档模板：周报";

  it("档案选了才有这一段，接在消息模板后面；没选时提示词里没有，运行页也不提", async () => {
    weekly();
    saveAgentSpec(app, { name: "writer", description: "写周报", prompt: "先收材料。", tools: ["search"] } as never, "user");
    const without = await turn((await thread("owner", false, "writer")).id, "写一下本周进展", { userId: "owner" });
    expect(without.system + without.message).not.toContain("文档模板");
    expect((await chosen(without.runId))[0].text).not.toContain("写文档");
    saveAgentSpec(app, { name: "writer", docTemplate: "weekly" } as never, "user");
    const r = await turn((await thread("owner", false, "writer")).id, "写一下本周进展", { userId: "owner" });
    expect(r.system.indexOf(DOC)).toBeGreaterThan(r.system.indexOf("## 消息模板：问答"));
    expect(r.system).toContain("写文档（飞书文档、工作文件、知识库页面）时按这一份；发消息和最后的回答按上面那份。");
    expect(r.system).toContain("- 写出去前自己对一遍：写了谁做吗");
    expect(r.system).toContain("先写结论，再写下周要做什么。");
    expect((await chosen(r.runId))[0].text).toContain("写文档按“周报”（档案 writer选的）");
  });

  it("会话中途换了、改了或取消了文档模板，下一轮给出来", async () => {
    weekly();
    design();
    saveAgentSpec(app, { name: "writer", description: "写周报", prompt: "先收材料。", tools: ["search"] } as never, "user");
    const t = await thread("owner", false, "writer");
    await turn(t.id, "第一句", { userId: "owner" });
    saveAgentSpec(app, { name: "writer", docTemplate: "weekly" } as never, "user");
    const added = await turn(t.id, "第二句", { userId: "owner" });
    expect(added.message).toContain("# 文档模板换了");
    expect(added.message).toContain(DOC);
    expect(added.message).not.toContain("消息模板换了");
    expect((await turn(t.id, "第三句", { userId: "owner" })).message).not.toContain("文档模板");
    saveAgentSpec(app, { name: "writer", docTemplate: "design-note" } as never, "user");
    expect((await turn(t.id, "第四句", { userId: "owner" })).message).toContain("## 文档模板：方案说明");
    saveAgentSpec(app, { name: "writer", docTemplate: "" } as never, "user");
    expect((await turn(t.id, "第五句", { userId: "owner" })).message).toContain("没有指定文档模板");
  });

  it("规则选的盖过档案的；它设的唤醒沿用；选的那份删掉了退回档案的并说明", async () => {
    weekly();
    design();
    saveAgentSpec(app, { name: "checker", description: "查报警", prompt: "查原因。", tools: ["search"], docTemplate: "design-note" } as never, "user");
    await saveRule(app, {
      name: "报警处理", description: "有报警就查", enabled: true, trigger: { event: "message" }, conditions: { field: "chat.id", op: "equals", value: "oc_project" },
      actions: [{ type: "agent", spec: "checker", task: "查一下这条报警", reply: "auto", docTemplate: "weekly" }],
    } as never, "user", "owner");
    await dispatchRuleEvent(app, { key: "lark:om_alarm", kind: "message", at: new Date().toISOString(), chat: { id: "oc_project", name: "项目 A 报警群", kind: "group" }, sender: { name: "发布系统", kind: "bot" },
      message: { id: "om_alarm", text: "发票接口超时", type: "text", mentionsOwner: false, mentionsBot: false, topicId: null }, via: "capture" } as never);
    const fire = async () => {
      for (const { id } of await all<{ id: string }>(app.db, "select id from runs where kind='rule-fire' and status='queued'")) { await __testHandlers.get("rule-fire")!(await contextOf(id)); await finish(id); }
      const { id } = (await all<{ id: string }>(app.db, "select id from runs where kind='agent' order by created_at desc, rowid desc limit 1"))[0];
      await __testHandlers.get("agent")!(await contextOf(id));
      return { runId: id, ...seen.at(-1)! };
    };
    const r = await fire();
    expect(r.system).toContain(DOC);
    expect(r.system).not.toContain("## 文档模板：方案说明");
    expect((await chosen(r.runId))[0].text).toContain("写文档按“周报”（规则「报警处理」选的）");

    const t = await thread("owner", true);
    const out = await fireWake(app, { note: "把结论补进周报", target: { conversationId: t.id }, setBy: { runId: r.runId, agent: "checker" }, setAt: new Date().toISOString() });
    const woken = await getRun(app, out.runId!);
    expect(woken.input.docTemplate).toBe("weekly");
    await threadTurn(await contextOf(woken.id), t.id, (await threadMessages(app, t.id, { limit: 5 })).slice(-1), "owner");
    expect(seen.at(-1)!.system).toContain(DOC);

    deleteAnswer(app, "templates", "weekly");
    await threadTurn(await contextOf(woken.id), t.id, (await threadMessages(app, t.id, { limit: 5 })).slice(-1), "owner");
    expect((await chosen(woken.id)).at(-1)!.text).toContain("文档模板 weekly 已经不在了");
  });
});

it("关掉“回答方式”这一种 context：对话不带这两段，也不记选择", async () => {
  syncModules({ context: { disabled: ["answers"] } });
  try {
    const r = await turn((await thread()).id, "退款多久到账？", { userId: "owner" });
    expect(r.system + r.message).not.toMatch(/消息模板|写给谁看/);
    expect(await chosen(r.runId)).toEqual([]);
  } finally { syncModules({}); }
});

it("不写给人看的运行没有这两段", async () => {
  await runRole(app, { role: "assistant", userId: "owner", spaceId: "personal", runId: null, profileId: "demo", task: "整理退款规则。" });
  expect(seen).toHaveLength(1);
  expect(seen[0].system + seen[0].message).not.toMatch(/消息模板|写给谁看/);
});

it("知识库里存一份同名的就盖过内置，删掉就恢复", async () => {
  const file = join(app.libraryDir, "_answers", "audiences", "product-ops.md");
  saveAnswer(app, "audiences", "product-ops", { name: "产品运营", description: "改过的", roles: ["产品"], plain: 1, body: "只写用户看得见的变化。" });
  expect(existsSync(file)).toBe(true);
  expect((await turn((await thread("xiaolin")).id, "发票怎么开？", { userId: "xiaolin" })).message).toContain("只写用户看得见的变化。");
  expect(deleteAnswer(app, "audiences", "product-ops").restored).toMatchObject({ origin: "builtin" });
  expect(existsSync(file)).toBe(false);
  expect((await turn((await thread("xiaolin")).id, "发票怎么开？", { userId: "xiaolin" })).message).not.toContain("只写用户看得见的变化。");
});
