import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";
import { checksAsked } from "./coding.ts";

// FAKE_MODE=uidesign: the design assistant (test/loops/uidesign/uidesign-briefs.test.ts). A new signal carrying
// `UIDESIGN_CALL:<base64 of {tool, args}>` makes that one omem tool call and says what it returned;
// the designer's answer coming back (`[设计同学]`) is acknowledged.
export async function designUI({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const fresh = prompt.slice(Math.max(0, prompt.indexOf("## 新信号与进展")));
  const marker = /UIDESIGN_CALL:([A-Za-z0-9+/=]+)/.exec(fresh);
  if (marker) {
    const { tool, args } = JSON.parse(Buffer.from(marker[1], "base64").toString("utf8")) as { tool: string; args: Record<string, unknown> };
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "fake-uidesign", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
    try {
      const result = await client.callTool({ name: tool, arguments: args });
      const text = (result.content as { type: string; text?: string }[]).map(c => c.text ?? "").join("");
      await say(JSON.stringify({ tool, isError: !!result.isError, text }));
    } finally { await client.close(); }
  } else await say(fresh.includes("[设计同学]") ? "已按设计同学的结论回群。" : "已读。");
  return { stopReason: "end_turn" };
}

// FAKE_MODE=uidesign-proto: the prototyper (test/loops/uidesign/uidesign-protos.test.ts). The task's last
// `PROTO_SCRIPT:<base64 of steps>` is done in order in the session's working directory: write a
// file, remove one, or make an omem tool call; it says the calls' results (and the session) as JSON.
export async function prototypeUI({ p, prompt, say, sessions, cwds, resumed }: Scenario): Promise<PromptResponse> {
  const marks = [...prompt.matchAll(/PROTO_SCRIPT:([A-Za-z0-9+/=]+)/g)];
  // `{proto}` in a step stands for the prototype's id, read from the task (a standalone page's folder protos/<id>/).
  const protoId = /protos\/(udp[\w-]+)\//.exec(prompt)?.[1] ?? "";
  const script = marks.length ? Buffer.from(marks.at(-1)![1], "base64").toString("utf8").replaceAll("{proto}", protoId) : "[]";
  const steps = JSON.parse(script) as ({ write: string; text: string } | { remove: string } | { call: string; args: Record<string, unknown> })[];
  const cwd = cwds.get(p.sessionId)!;
  const results: { tool: string; isError: boolean; text: string }[] = [];
  let client: Client | null = null;
  try {
    for (const st of steps) {
      if ("write" in st) {
        mkdirSync(dirname(join(cwd, st.write)), { recursive: true });
        writeFileSync(join(cwd, st.write), st.text);
      } else if ("remove" in st) rmSync(join(cwd, st.remove), { force: true });
      else {
        if (!client) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          client = new Client({ name: "fake-proto", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
        }
        const r = await client.callTool({ name: st.call, arguments: st.args }, undefined, { timeout: 120_000 });
        results.push({ tool: st.call, isError: !!r.isError, text: (r.content as { type: string; text?: string }[]).map(c => c.text ?? "").join("") });
      }
    }
  } finally { await client?.close(); }
  await say(JSON.stringify({ session: p.sessionId, resumed: resumed.has(p.sessionId), results }));
  return { stopReason: "end_turn" };
}

// FAKE_MODE=design: the designer (src/designs). Assessing someone else's design: it reads the document,
// hands in what the author decided with concerns; assessing again, it first leaves out the old
// concern (refused), then gives its state. Writing an own design: one decision with every field.
export async function design({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-design", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
    if (process.env.FAKE_DESIGN === "none") { await say("看完了，没交"); return { stopReason: "end_turn" as const }; }
    if (prompt.includes("# 评估技术方案")) {
      const ref = /src:([A-Za-z0-9_-]+)/.exec(prompt)?.[1];
      const doc = ref ? await call("read_source", { source: ref }) : null;
      const decisions = [
        { kind: "change", title: "退款金额改由订单服务计算", fields: { behavior: { brief: "三个页面各算一遍 → 都调订单服务" } }, concerns: [{ level: "problem", text: "对账报表读的是落库前的金额，方案没有改它", where: ["report/daily.ts:88"] }, { level: "question", text: "旧订单的退款记录要不要回填" }] },
        { kind: "add", title: "部分发货的订单按已发货行退", stated: false, fields: { behavior: { brief: "方案没写部分发货" } } },
      ];
      if (prompt.includes("## 上一版的评估")) {
        const missing = await call("submit_design", { facts: [{ text: "文档第 2 版补了对账报表" }], decisions: [{ ...decisions[0], id: "D1", concerns: [] }] });
        const done = await call("submit_design", {
          facts: [{ text: "文档第 2 版补了对账报表" }],
          decisions: [{ ...decisions[0], id: "D1", concerns: [{ id: "C2", level: "problem", text: "对账报表读的是落库前的金额，方案没有改它", state: "resolved", note: "第 2 版改了报表" }, { id: "C3", level: "question", text: "旧订单的退款记录要不要回填", state: "open" }] }, { ...decisions[1], id: "D2" }],
          concerns: [{ id: "C1", level: "risk", text: "没写发布顺序", state: "dropped", note: "第 2 版写了" }],
          note: "文档第 2 版",
        });
        await say(`重新评估 ${JSON.stringify({ missing: missing.isError ? text(missing) : null, done: done.isError ? text(done) : "ok" })}`);
        return { stopReason: "end_turn" as const };
      }
      const r = await call("submit_design", { facts: [{ text: "退款金额现在在三个地方算", refs: ref ? [`src:${ref}`] : [] }], decisions, concerns: [{ level: "risk", text: "没写发布顺序" }] });
      await say(`评估完成 ${JSON.stringify({ read: doc && !doc.isError, submitted: r.isError ? text(r) : "ok", hasDoc: prompt.includes("## 方案文档"), hasRepo: prompt.includes("## 要核对的仓库"), hasNote: prompt.includes("## 本人关心的") })}`);
      return { stopReason: "end_turn" as const };
    }
    if (prompt.includes("# 写方案")) {
      const field = (brief: string) => ({ brief });
      const r = await call("submit_design", {
        facts: [{ text: "退款金额在两个页面各算一遍", refs: ["refund.ts:1"] }],
        decisions: [{
          kind: "change", title: "退款金额在订单行上算，页面不再自己合计", reqs: ["退款只算已发货行"],
          fields: { behavior: { brief: "页面合计 → computeRefund", table: { head: ["情况", "现在", "改后"], rows: [["部分发货", "全退", "只退已发货行"]] } }, where: field("order/refund.ts 一处"), callers: field("导出任务"), migration: field("不涉及：只改计算") },
          question: { text: "运费怎么退", options: ["按金额比例", "按件数比例"], recommended: 0 },
        }],
      });
      await say(`写好了 ${r.isError ? text(r) : "ok"}`);
      return { stopReason: "end_turn" as const };
    }
    await say("不认识的任务");
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// FAKE_MODE=uidesign-fix: a style-only delegation (test/loops/uidesign/uidesign-fix.test.ts). The coder follows the
// task's `FIX_SCRIPT:<base64 of turns>`: each turn of the session (the first, then each “这一轮作废了”)
// writes or removes files in its working directory; a review check approves.
export async function fixUI({ p, prompt, say, sessions, cwds, fixScripts }: Scenario): Promise<PromptResponse> {
  if (prompt.includes("只输出一个 JSON")) {
    await say("{}");
    return { stopReason: "end_turn" as const };
  }
  const checks = checksAsked(prompt);
  if (checks.length) {
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "fake-fix-review", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
    try {
      for (const { label, name } of checks) await client.callTool({ name: "submit_review", arguments: { verdict: "approved", summary: `${label}：只动了样式`, findings: [], ...(name ? { check: name } : {}) } });
    } finally { await client.close(); }
    await say("结论：通过");
    return { stopReason: "end_turn" as const };
  }
  // The task's title may carry a cut-off copy: the longest one is the whole script.
  const mark = [...prompt.matchAll(/FIX_SCRIPT:([A-Za-z0-9+/=]+)/g)].map((m) => m[1]).sort((x, y) => y.length - x.length)[0];
  // Kept in a file too: a resumed session may be a new process of this agent.
  const stateFile = join(tmpdir(), `omem-fake-fix-${process.env.FAKE_FIX_TAG ?? ""}${p.sessionId.replace(/[^\w-]/g, "_")}.json`);
  if (mark) fixScripts.set(p.sessionId, { turns: JSON.parse(Buffer.from(mark, "base64").toString("utf8")), at: 0 });
  else if (!fixScripts.has(p.sessionId) && existsSync(stateFile)) fixScripts.set(p.sessionId, JSON.parse(readFileSync(stateFile, "utf8")));
  const s = fixScripts.get(p.sessionId);
  const turn = s ? s.turns[s.at++] ?? [] : [];
  if (s) writeFileSync(stateFile, JSON.stringify(s));
  const cwd = cwds.get(p.sessionId)!;
  for (const st of turn) {
    if ("write" in st) {
      mkdirSync(dirname(join(cwd, st.write)), { recursive: true });
      writeFileSync(join(cwd, st.write), st.text);
    } else rmSync(join(cwd, st.remove), { force: true });
  }
  await say(`改了 ${turn.length} 处样式${prompt.includes("这一轮作废了") ? "（回退后重做）" : ""}。`);
  return { stopReason: "end_turn" as const };
}
