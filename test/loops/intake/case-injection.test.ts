import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { run } from "../../../src/core/db.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { mentionChannel } from "../../../src/loops/mentions/channel.ts";
import { triageMaterial } from "../../../src/loops/mentions/triage.ts";
import { startHandling } from "../../../src/loops/mentions/handling.ts";
import { defaultContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { listenMeetingHead } from "../../../src/loops/intake/listen-meetings.ts";
import { playbookPath } from "../../../src/loops/intake/listen-cases.ts";
import { watchedMaterial } from "../../../src/loops/intake/session.ts";
import { directExperience, recordCase } from "../../../src/loops/intake/watch-trial.ts";

afterEach(() => { vi.useRealTimers(); syncModules({}); });

it("五个真实入口沿用迁移之前的提示字节及各自预算", async () => {
  const app = await testApp();
  try {
    // The digests below were taken with times shown in this zone; the runner's own zone must not change them.
    // Message times in a watched batch follow the process zone (session/history.ts), the rest the configured one.
    process.env.TZ = app.config.timezone = "Asia/Tokyo";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-01T06:00:00Z"));
    const chatId = "oc_case", chatName = "测试群", spaceId = "personal";
    const d = await defaultContext(app);
    const c = await saveContext(app, { id: "ctx_book", userId: "owner", kind: "place", name: "值班", chats: [chatId], spaceId });
    const book = "逐字核对。".repeat(1100);
    for (const ctx of [c, d]) await upsertSource(app, { spaceId, kind: "work", uri: "work/" + playbookPath(ctx), title: "经验", text: book });
    for (let i = 0; i < 9; i++) {
      const id = await recordCase(app, c, { chatId, chatName, runId: null, asker: "甲", ask: "联调联络单" + i, decision: "quiet", reason: "已答" });
      await run(app.db, "update reply_samples set id=?, chat_kind=?, created_at=? where id=?", "rs_case" + i,
        i === 8 ? "item" : "group", new Date(Date.now() - (8 - i) * 1000).toISOString(), id);
    }
    const m = { id: "om_question", sender: "甲", senderId: "ou_a", text: "联调联络单", atMs: Date.now(), topicId: null, quoted: null, sourceId: null, ref: null };
    const input = { chatId, chatName, chatKind: "group" as const, topicId: null, spaceId, messages: [m], messageIds: [m.id] };
    const channel = mentionChannel("lark");
    const material = await triageMaterial(app, "owner", channel, input);
    const from = await createRun(app, { kind: "mention", userId: "owner", spaceId, title: "分诊" });
    const t = { action: "handle" as const, what: "联调", handler: "assistant", urgency: "normal" as const, canProgress: false, reason: "核对", by: "设置" as const };
    const handling = await startHandling(app, channel, from, input, [m], t, null, material);
    const meeting = await listenMeetingHead(app, c.id, false);
    const batch = await watchedMaterial(app, [{ id: "m_case", role: "user", createdAt: new Date().toISOString(), text: m.text, meta: { speaker: m.sender, chatId } }],
      { listening: c, focus: undefined }, async () => ({ memoriesFor: async () => "" }));
    const direct = await directExperience(app, { chatId, text: m.text, userId: "owner", guest: false });
    const slice = (n: number) => book.slice(0, n - 1) + "…";
    expect(material.相近的案例.split("\n")).toHaveLength(6);
    expect(material.相近的案例).not.toContain("rs_case8");
    expect(material.有人找你的经验).toBe(slice(2500));
    const task = String(handling.input.task).replaceAll(from.id, "原分诊");
    expect(task).toContain(slice(3000));
    expect(meeting.join("\n")).toContain(slice(3000));
    expect(batch.facts).toContain(slice(4000));
    expect(direct!.text).toContain(slice(4000));
    // 在迁移前（cba75402b）独立生成的全段摘要，固定时间、名称、ID；不从新 renderer 生成预期。
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(Object.fromEntries(Object.entries({ triage: JSON.stringify(material), handling: task, meeting: JSON.stringify(meeting), batch: batch.full, direct: direct!.text })
      .map(([site, value]) => [site, digest(value)]))).toMatchInlineSnapshot(`
        {
          "batch": "7b84d2a3a3a8e58e9ae962a6e27319c2b9ebfffae6b2b8e87c626fb476608194",
          "direct": "d28cdf85ea559fbbcc14ea420204d06b13cc3a27b04f0e13e6305905989c32bd",
          "handling": "81260b971c1dee91dba57ffe6b2599245b451d9f143064ca02e5be22df58ebb5",
          "meeting": "d36210042d0185b5b81158496498e6ce24b4c11700368d433d99f753437e8d91",
          "triage": "370cefdd0acf8ad6fb31879835b1639911279d1a54240f14452dae9b621b1b61",
        }
      `);
  } finally { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

it.each(["cases", "intake"])("关闭 %s：四个端口不取数，不初始化默认关注；旧分诊材料的同名段也不进入处理任务", async off => {
  const app = await testApp();
  try {
    const c = await saveContext(app, { id: "ctx_quiet", userId: "owner", kind: "place", chats: ["oc_quiet"], spaceId: "personal" });
    const from = await createRun(app, { kind: "mention", userId: "owner", spaceId: "personal", title: "旧分诊" });
    syncModules(off === "cases" ? { context: { disabled: ["cases"] } } : { modules: { disabled: ["intake"] } });
    const { caseSite } = await import("../../../src/loops/intake/injection.ts");
    const { watchExperience } = await import("../../../src/loops/intake/watch-trial.ts");
    const never = vi.fn((): never => { throw new Error("关着仍在取数"); });
    const blocked = new Proxy(app, { get: never });
    const site = await caseSite(blocked, "owner", "personal", null);
    expect(await site.taskNear({ text: "问题" })).toBe("");
    expect(await site.taskBook("triage", never)).toBe("");
    expect(await site.taskBook("handling", never)).toBe("");
    expect(await site.taskBook("meeting", never)).toBe("");
    expect(await site.turnNear({ text: "问题", contextId: c.id })).toEqual({ text: "", ids: [] });
    expect(await site.turnBook(c)).toBe("");
    expect((await watchExperience(blocked, c, { text: "问题" })).picked.cases).toEqual([]);
    expect(await directExperience(blocked, { chatId: "oc_quiet", text: "问题", userId: "owner", guest: false })).toBeNull();
    expect(never).not.toHaveBeenCalled();
    const input = { chatId: "oc_quiet", chatName: "示例", chatKind: "group" as const, topicId: null, messageIds: ["om_q"] };
    const message = { id: "om_q", sender: "甲", senderId: null, text: "问题", atMs: Date.now(), topicId: null, quoted: null, sourceId: null, ref: null };
    const t = { action: "handle" as const, what: "", handler: "assistant", urgency: "normal" as const, canProgress: false, reason: "", by: "设置" as const };
    const task = (await startHandling(app, mentionChannel("lark"), from, input, [message], t, null, { 相近的案例: "不应带入旧案例", 有人找你的经验: "不应带入旧经验", 其他: "应该保留的材料" })).input.task;
    expect(task).not.toContain("不应带入");
    expect(task).toContain("应该保留的材料");
  } finally { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});
