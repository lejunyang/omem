import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { conversationReviewContext, startConversationReview } from "../../../src/loops/chat/conversation-review.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { addRunEvent, createRun, listRuns, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { addMessage, createThread, getThread, type Thread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { one, run } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { getCase } from "../../../src/loops/improve/evals/cases.ts";
import { recordCommand, recordTool } from "../../../src/loops/improve/evals/tape.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { markUsed, recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";

const at = (hours: number, minutes = 0) => new Date(Date.UTC(2025, 0, 1, hours, minutes)).toISOString();

describe("owner's conversation review", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-conversation-review-"));
  const promptLog = join(home, "prompts.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    webUrl: "https://omem.example.com",
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PROMPT_LOG: promptLog } }] },
  }));
  const { app, server } = await boot(readyHome(home), { port: 0, background: false, quiet: true });
  const member = createUser(app, { name: "小林", id: "member-test" });
  const authorization = `Bearer ${createApiToken(app, member.id)}`;
  afterAll(async () => { releaseAll(); await server.close(); });

  function past(t: Thread, question: string, answer: string, hour: number, options?: { host?: boolean; member?: boolean; asker?: string; minute?: number; finishMinute?: number }) {
    const q = addMessage(app, t.id, "user", question, null, options?.asker ? { asker: options.asker } : {});
    const r = createRun(app, { kind: "ask", spaceId: t.spaceId, title: question, userId: options?.member ? member.id : "owner",
      input: { conversationId: t.id, messageIds: [q], ...(options?.host && { wake: { note: "系统唤醒" } }) } });
    const b = addMessage(app, t.id, "assistant", answer, r.id);
    run(app.db, "update messages set created_at = ? where id = ?", at(hour, options?.minute), q);
    const finish = at(hour, options?.finishMinute ?? (options?.minute ?? 0) + 1);
    run(app.db, "update messages set created_at = ? where id = ?", finish, b);
    run(app.db, "update runs set status='done', created_at=?, started_at=?, finished_at=?, output=? where id=?",
      at(hour, options?.minute), at(hour, options?.minute), finish, JSON.stringify({ answer }), r.id);
    return r.id;
  }

  it("opens only for the owner, freezes the segment's IDs, and validates explicit bounds", async () => {
    const t = createThread(app, { userId: "owner", channel: "web", spaceId: "personal", title: "退款排查" });
    const a = past(t, "第一问", "第一答", 0, { finishMinute: 30 });
    const wake = past(t, "宿主轮", "宿主答", 1, { host: true });
    const b = past(t, "第二问", "第二答", 6, { minute: 30 }); // exactly six hours after the previous answer
    const c = past(t, "第三问", "第三答", 13);
    const url = `/api/conversations/${t.id}/review`;
    expect((await server.inject({ method: "POST", url, headers: { authorization } })).statusCode).toBe(403);
    // Without bounds only this matter: b came six hours later. With bounds the segment still reaches it.
    const alone = await server.inject({ method: "POST", url, payload: { runId: a } });
    expect(getThread(app, alone.json().conversationId).settings.conversationReview?.runIds).toEqual([a]);
    const r = await server.inject({ method: "POST", url, payload: { runId: a, to: b } });
    expect(r.statusCode).toBe(200);
    expect(getThread(app, r.json().conversationId)).toMatchObject({ channel: "web", key: null, userId: "owner", title: "复盘：退款排查",
      settings: { conversationReview: { conversationId: t.id, runIds: [a, b] } } });
    for (const body of [{ runId: wake }, { runId: a, to: c }, { from: wake, to: b }]) {
      expect((await server.inject({ method: "POST", url, payload: body })).statusCode).toBe(400);
    }
    const narrow = await server.inject({ method: "POST", url, payload: { from: b, to: b } });
    expect(getThread(app, narrow.json().conversationId).settings.conversationReview?.runIds).toEqual([b]);
    const latest = await server.inject({ method: "POST", url });
    expect(getThread(app, latest.json().conversationId).settings.conversationReview?.runIds).toEqual([c]);
    await expect(receive(app, { conversationId: r.json().conversationId, userId: member.id, text: "继续" })).rejects.toThrow();
  });

  it("opens a private web link for the Feishu reply anchor without queuing a model run", async () => {
    const old = createThread(app, { userId: "owner", channel: "lark", key: "oc_demo#omt_old", spaceId: "personal", title: "原话题" });
    const anchor = past(old, "原问题", "原回答", 1);
    run(app.db, "insert into lark_sent(message_id,chat_id,run_id,conversation_id,at) values(?,?,?,?,?)", "om_demo", "oc_demo", anchor, old.id, at(1, 1));
    const before = listRuns(app).length;
    const r = await receive(app, { channel: "lark", chatId: "oc_demo", userId: "owner", text: "/复盘", quote: { messageId: "om_demo" } });
    expect(r.runId).toBeNull();
    expect(r.reply).toContain("https://omem.example.com/#/ask/");
    expect(getThread(app, /#\/ask\/(\w+)/.exec(r.reply!)![1]).settings.conversationReview).toEqual({ conversationId: old.id, runIds: [anchor] });
    expect(listRuns(app)).toHaveLength(before);
    const denied = await receive(app, { channel: "lark", chatId: "oc_demo", userId: "owner", asker: "小林", text: "/复盘", quote: { messageId: "om_demo" } });
    expect(denied.reply).toContain("只有本人");
    expect(denied.runId).toBeNull();
  });

  it("gives every new turn the historic evidence and filters old knowledge by time and use", async () => {
    const t = createThread(app, { userId: "owner", channel: "web", title: "退款原因", spaceId: "personal" });
    const a = past(t, "退款为什么一直等待？", "没查到，需要补时间。", 1, { asker: "小王" });
    const b = past(t, "再查一下支付事件", "支付事件的签名状态表明退款单被拒绝。", 2);
    const extra = addMessage(app, t.id, "user", "运行期间补充的区域", a, { asker: "小王" });
    run(app.db, "update messages set created_at = ? where id = ?", at(1, 1), extra);
    run(app.db, "update runs set output = json_set(output, '$.steered', json(?)) where id = ?", JSON.stringify([extra]), a);
    const memory = (text: string, time: string) => {
      const m = remember(app, { spaceId: "personal", kind: "fact", subject: "支付事件", content: text });
      run(app.db, "update memories set created_at=?, updated_at=? where id=?", time, time, m.id);
      return m.id;
    };
    const used = memory("退款单从支付事件查看签名，查过的记忆。", at(0));
    const missed = memory("判断退款单是否送达，看支付事件的签名状态。", at(0));
    const late = memory("后来才补写的支付事件签名口径。", at(3));
    recordRecalls(app, [used], { runId: a, via: "passive" });
    markUsed(app, a, [used]);
    for (const name of ["payment-read", "payment-missed", "payment-late"]) {
      const p = writePage(app, "personal", name, { meta: { title: `支付事件 ${name}`, summary: "查看签名状态" }, body: "签名失败时事件会拒绝。" }, { commit: false });
      run(app.db, "update pages set updated_at=? where id=?", at(name === "payment-late" ? 3 : 0), p.id);
      const s = saveSkill(app, { name, description: `查支付事件签名状态 ${name}`, body: "查看事件返回。" }, "user");
      const d = new Date(at(name === "payment-late" ? 3 : 0));
      utimesSync(join(s.dir, "SKILL.md"), d, d);
    }
    recordCommand(app, a, { command: "demo-cli", args: ["events", "--since", "1h"], code: 2, stdout: "录像输出的开头", stderr: "缺少权限" });
    recordTool(app, b, "read_page", { page: "personal/payment-read" }, { text: "Wiki 原文", isError: false }, 15, false);
    recordTool(app, b, "read_skill", { name: "payment-read" }, { text: "技能原文", isError: false }, 10, false);
    addRunEvent(app, a, "skills", { top: [{ name: "payment-read", suggested: true }] });
    addRunEvent(app, a, "status", { text: "命令拦截：原权限说明", commandGate: {} });
    addRunEvent(app, a, "tool", { id: "cmd", title: "demo-other list", kind: "execute", status: "failed", output: "运行事件留下的错误" });
    const review = startConversationReview(app, "owner", t.id, { runId: b });
    const block = conversationReviewContext(app, review.settings.conversationReview!, "owner");
    for (const text of ["小王", "退款为什么一直等待", "运行期间补充的区域", "没查到，需要补时间", "60000 ms", "#1 $ demo-cli", "退出码 2", "录像输出的开头", "#2 $ demo-other", "原权限说明", `mem:${used}（passive，有引用或写入）`, "建议的技能：payment-read", "读过的技能：payment-read", "personal/payment-read"]) expect(block).toContain(text);
    const hints = block.split("当时库里就有")[1];
    for (const text of [missed, "Wiki personal/payment-missed", "技能 payment-missed"]) expect(hints).toContain(text);
    for (const text of [used, late, "payment-read", "payment-late"]) expect(hints).not.toContain(text);
    const base: ToolContext = { app, actor: "user", runId: null, userId: "owner", spaceId: "personal", spaces: null, tools: null };
    expect((await callTool(base, "read_run", { run: a, call: 1 })).text).toContain("录像输出的开头\n\n错误输出：\n缺少权限");
    expect((await callTool(base, "read_run", { run_id: a, call: 2 })).text).toContain("运行事件留下的错误");
    for (const text of ["看看哪一步走偏了", "我补充一下时间"]) {
      const r = await receive(app, { userId: "owner", conversationId: review.id, text });
      expect((await waitForRun(app, r.runId!)).status).toBe("done");
      const prompt = JSON.parse(readFileSync(promptLog, "utf8").trim().split("\n").at(-1)!);
      expect(prompt).toContain('先用 read_skill(name="conversation-review")');
      expect(prompt).toContain(missed);
      expect(prompt).toContain(text);
    }
  }, 60_000);

  it("limits large transcripts to a directory and rejects non-owner evaluation writes", async () => {
    const t = createThread(app, { userId: "owner", channel: "web", spaceId: "personal", title: "订单" });
    const a = past(t, "订单为什么失败？", "甲".repeat(26_000), 1);
    const review = startConversationReview(app, "owner", t.id);
    const settings = review.settings.conversationReview!;
    const ctx = conversationReviewContext(app, settings, "owner");
    expect(ctx.length).toBeLessThanOrEqual(24_000);
    expect(ctx).toContain("轮次目录");
    const doing = past(review, "就这样改", "已收到", 2);
    const memberDoing = past(t, "成员的问题", "只给成员的回答", 2, { member: true });
    const base: ToolContext = { app, actor: "agent", runId: doing, userId: "owner", spaceId: "personal", spaces: null, tools: null };
    const args = { run: a, scope: "turn", reference: "用订单事件核对状态", rubric: ["区分服务拒绝与未收到"], tags: ["订单"] };
    for (const denied of [{ userId: member.id }, { runId: memberDoing }, { runId: null }, { commandHomeUser: null }, { spaces: [] }]) {
      expect((await callTool({ ...base, ...denied }, "collect_eval_case", args)).isError).toBe(true);
    }
    const result = await callTool(base, "collect_eval_case", args);
    expect(result.isError, result.text).toBe(false);
    const caseId = /ec\w+/.exec(result.text)![0];
    expect(getCase(app, caseId, "owner")).toMatchObject({ reference: args.reference, rubric: [{ id: 1, text: args.rubric[0] }], tags: args.tags });
    expect(conversationReviewContext(app, settings, "owner")).toContain(`## 已在评测集里\n- ${caseId}`);
    const input = { kind: "case", conclusion: "按订单状态排查失败", refs: [`run:${a}`], detail: "现象：订单状态停在处理中；检查：按订单号查状态机日志，看最后一次流转" };
    const nomination = await callTool(base, "nominate_distill", input);
    expect(nomination.isError, nomination.text).toBe(false);
    expect(one<{ origin: string; refs: string }>(app.db, "select origin, refs from distill_nominations where run_id=?", doing)).toMatchObject({ origin: "review", refs: expect.stringContaining(`conv:${review.id}`) });
  });
});
