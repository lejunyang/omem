import { expect, it, vi } from "vitest";
import { answerAsk, cancelAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { gateOperation, signalDecision } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { contextOf, openCommandCardOnce } from "../../../../src/kernel/agent/command-gate/requests.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import type { ToolContext } from "../../../../src/kernel/tools/context.ts";
import { all, run } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

async function fixture() {
  const app = await testApp();
  const [rule] = await saveOperationRules(app,[{id:"write",revision:1,enabled:true,action:"approve",match:{kind:"command",executable:"acme"},approval:{waitSeconds:1}}]);
  await run(app.db,"insert into runs(id,kind,status,title,input,created_at) values('rtest','ask','running','test','{}',?)",new Date().toISOString());
  const ctx: ToolContext = {userId: "owner", app,runId:"rtest",spaceId:"personal",spaces:null,tools:null,actor:"agent"};
  const invoke = (cwd="/a", member="owner", argv=["write"]) => gateOperation(app,{...ctx,userId:member},{kind:"command",executable:"acme",argv,cwd});
  const ask = (prior = 0) => vi.waitFor(async () => {
    const pending = await listAsks(app, { status: "pending" });
    expect(pending.length).toBeGreaterThan(prior);
    return pending[0]!;
  }, { timeout: 3000, interval: 10 });
  return {app,ctx,rule:rule!,invoke,ask};
}
it("命令发卡时就有答复只交给原调用，超时后的批准才唤醒重试", async () => {
  const { app, invoke } = await fixture();
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  await run(app.db, "update runs set user_id='owner',input=? where id='rtest'", JSON.stringify({ conversationId: thread.id }));
  const messages = () => all<{ text: string }>(app.db, "select text from messages where conversation_id=?", thread.id);
  const emit = app.emit.bind(app), count = app.events.listenerCount("outlet-close");
  let reply = "approve", id = "";
  const delivery = vi.spyOn(app, "emit").mockImplementation(async event => {
    await emit(event);
    if (event.type !== "ask" || event.status !== "pending") return;
    id = event.id;
    if (reply === "fail") throw new Error("发卡失败");
    if (reply === "late") return;
    if (reply === "cancel") await cancelAsk(app, id, "已撤回");
    else await answerAsk(app, id, { by: "owner", approved: reply === "approve", choice: 0, deferEffects: reply === "defer" });
    if (reply !== "defer") expect(app.events.listenerCount("outlet-close")).toBe(count);
  });
  try {
    for (reply of ["approve", "refuse", "defer", "cancel"]) {
      const response = await invoke("/a", "owner", [reply]);
      expect(response.decision).toBe(reply === "approve" ? "allow" : "deny");
      const grant = await contextOf(app, id);
      expect(!!grant.used).toBe(reply === "approve");
      expect(grant).not.toHaveProperty("retryRunId");
      expect(await messages()).toEqual([]);
      expect(app.events.listenerCount("outlet-close")).toBe(count);
    }
    reply = "fail";
    await expect(invoke("/a", "owner", [reply])).rejects.toThrow("发卡失败");
    expect(app.events.listenerCount("outlet-close")).toBe(count);
    expect(signalDecision(await getAsk(app, id))).toBe(false);
    await cancelAsk(app, id);
    reply = "late";
    expect((await invoke("/a", "owner", [reply])).decision).toBe("pending");
    expect(app.events.listenerCount("outlet-close")).toBe(count);
    await answerAsk(app, id, { by: "owner", approved: true, choice: 0 });
    expect(await contextOf(app, id)).toHaveProperty("retryRunId", expect.any(String));
    expect(await messages()).toEqual([{ text: expect.stringContaining("原样重新执行") }]);
  } finally { delivery.mockRestore(); app.db.close(); }
});
it("binds a late one-shot approval to the member, directory and rule revision", async () => {
  const {app,rule,invoke,ask} = await fixture();
  expect((await invoke()).decision).toBe("pending");
  await answerAsk(app,(await ask()).id,{approved:true,by:"owner",choice:0});
  const wrong = await Promise.all([invoke("/b"),invoke("/a","other")]);
  expect(wrong.map(v => v.decision)).toEqual(["pending","pending"]);
  expect((await invoke()).decision).toBe("allow");
  const again = invoke();
  const id = (await ask(wrong.length)).id;
  await saveOperationRules(app,[{...rule,title:"changed"}]);
  await answerAsk(app,id,{approved:true,by:"owner",choice:0});
  expect((await again).decision).toBe("deny");
});
it("limits rule-wide approval to the live run and refuses wider choices for another approver", async () => {
  const {app,invoke,ask} = await fixture();
  const first = invoke();
  const id = (await ask()).id;
  await expect(answerAsk(app,id,{approved:true,by:"other",choice:2})).rejects.toThrow("本人");
  await answerAsk(app,id,{approved:true,by:"owner",choice:1});
  expect((await first).decision).toBe("allow");
  expect((await invoke("/b","owner",["different"])).decision).toBe("allow");
  await run(app.db,"update runs set status='done' where id='rtest'");
  expect((await invoke()).decision).toBe("pending");
});
it("只有同一轮、同一条审批链和同一目标共用发卡，失败后还能重开", async () => {
  const { app } = await fixture();
  const open = vi.fn(async (): Promise<never> => { throw new Error("发卡失败"); });
  try {
    const card = (run: string, chain: string, key: string) => openCommandCardOnce(app, run, chain, key, open);
    const calls = [card("a", "b", "c"), card("a", "b", "c"), card("a", "b", "d"), card("b", "b", "c"), card("a", "a", "c")];
    const settled = await Promise.allSettled(calls);
    expect(settled.every(r => r.status === "rejected")).toBe(true);
    expect(open).toHaveBeenCalledTimes(4);
    await expect(card("a", "b", "c")).rejects.toThrow("发卡失败");
    expect(open).toHaveBeenCalledTimes(5);
  } finally { app.db.close(); }
});
it("persists only the approved rule and consumes competing once requests atomically", async () => {
  const {app,invoke,ask} = await fixture();
  for (const approved of [false, true]) {
    const pair = [invoke(), invoke()];
    const { id } = await ask();
    await answerAsk(app, id, { approved, by: "owner", choice: 0 });
    expect((await Promise.all(pair)).map(v => v.decision).sort()).toEqual(approved ? ["allow", "deny"] : ["deny", "deny"]);
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
    expect(!!(await contextOf(app, id)).used).toBe(approved);
  }
  const next = invoke();
  await answerAsk(app,(await ask()).id,{approved:true,by:"owner",choice:2});
  expect((await next).decision).toBe("allow");
  expect(app.config.security.operationRules[0]?.action).toBe("allow");
});

it("reserves once for a single ACP prompt and atomically consumes only at its wrapper", async () => {
  const { app, ctx, ask } = await fixture();
  const op = { kind: "command" as const, executable: "acme", argv: ["write"], cwd: "/a" };
  const check = (stage: "before-wrapper" | "wrapper", commandTurn: string) =>
    gateOperation(app, { ...ctx, commandTurn }, op, { stage });
  const pair = [check("before-wrapper", "original"), check("before-wrapper", "original")];
  await answerAsk(app, (await ask()).id, { approved: true, by: "owner", choice: 0 });
  expect((await Promise.all(pair)).map(r => r.decision).sort()).toEqual(["allow", "deny"]);
  expect((await check("wrapper", "next")).decision).toBe("pending");
  expect((await Promise.all([check("wrapper", "original"), check("wrapper", "original")]))
    .map(r => r.decision).sort()).toEqual(["allow", "pending"]);
});
