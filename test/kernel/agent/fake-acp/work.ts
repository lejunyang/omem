import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";

export async function startSituation({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  if (prompt.includes("这是一条持续跟进规则的开始条件")) {
    await say(JSON.stringify({ name: "开始演练", trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "演练开始" }, judge: "code" }));
  } else if (prompt.includes("窗口已到。只核对已有材料") && prompt.includes("版本 B")) {
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "fake-situation", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
    try {
      const result = await client.callTool({ name: "update_situation", arguments: { summary: "已核对版本 B 的恢复。" } });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      await say("交了演练小结。");
    } finally { await client.close(); }
  } else await say("已检查演练范围，依据记录在当前会话。");
  return { stopReason: "end_turn" };
}

export async function workOnDevice({ p, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "device-worker", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name,e.value])) } as Record<string,string> }));
  try {
    if (process.env.FAKE_MODE === "device-lark") {
      const results = [];
      const pages = new Map<string, string>();
      for (const { pageFrom, ...request } of JSON.parse(process.env.FAKE_LARK_READS!)) {
        const command: string[] | undefined = request.arguments.command;
        if (pageFrom) {
          const token = pages.get(pageFrom);
          if (!token) throw new Error(`上页的工具响应缺少 ${pageFrom} 的续页令牌`);
          command!.push("--page-token", token);
        }
        const result = await client.callTool(request);
        const text = (result.content as { text: string }[])[0].text;
        if (command?.[1] === "+chat-messages-list" && !result.isError) {
          const page = JSON.parse(text.split("\n\n", 1)[0]);
          if (page.has_more) pages.set(command[command.indexOf("--chat-id") + 1], page.page_token);
        }
        results.push({ denied: !!result.isError, text: text.slice(0, 350), truncated: text.includes("…（已截断") });
      }
      await say(JSON.stringify(results));
      return { stopReason: "end_turn" };
    }
    if (process.env.FAKE_MODE === "device-platform") {
      const servers = sessions.get(p.sessionId)!;
      const docs = servers.find(s => s.name === "reports");
      if (!docs || !("command" in docs)) throw new Error("缺少平台只读服务");
      const reports = new Client({ name: "report-reader", version: "1" });
      await reports.connect(new StdioClientTransport({ command: docs.command, args: docs.args, env: Object.fromEntries(docs.env.map(e => [e.name,e.value])) }));
      try {
        const report = await reports.callTool({name:"lookup",arguments:{}});
        const skill = await client.callTool({name:"read_skill",arguments:{name:"report-guide"}});
        const list = async (name: string, args: Record<string, string>) =>
          JSON.stringify((await client.callTool({ name, arguments: args })).content);
        const catalog = await list("list_skills", {});
        const members = (text: string) => ({ mounted: text.includes("project-guide"), hidden: text.includes("other-guide") });
        const group = members(await list("list_skills", { group: "guides" }));
        const hub = members(await list("read_skill", { name: "guides" }));
        const file = "references/check.md";
        const projectFile = await list("read_skill", { name: "project-guide", file });
        const hiddenBody = await client.callTool({ name: "read_skill", arguments: { name: "other-guide" } });
        const hiddenFile = await client.callTool({ name: "read_skill", arguments: { name: "other-guide", file } });
        const attachment = (key: string) => client.callTool({ name: "lark_read", arguments: {
          command: ["im", "+messages-resources-download", "--message-id", "om_reports", "--file-key", key],
        } });
        const saved = await attachment("file_saved");
        const pending = await attachment("file_pending");
        const moved = await attachment("file_moved");
        const externalWrite = await client.callTool({name:"lark_write",arguments:{command:["task","+create"],summary:"创建测试任务"}});
        const outside = await client.callTool({name:"remember",arguments:{space:"other",kind:"fact",content:"项目 A 每周二检查。"}});
        const offered = await client.listTools();
        await say(JSON.stringify({report:report.content,skill:skill.content,saved:saved.content,pending:pending.content,
          catalog:{global:catalog.includes("global-guide"),hidden:catalog.includes("other-guide"),group:catalog.includes("guides")},
          group,hub,projectFile,hiddenBodyDenied:!!hiddenBody.isError,hiddenFileDenied:!!hiddenFile.isError,
          moved:moved.content,movedDenied:!!moved.isError,pendingDenied:!!pending.isError,externalWriteDenied:!!externalWrite.isError,
          outsideDenied:!!outside.isError,writer:servers.some(s => s.name === "writer"),platformRead:offered.tools.some(t => t.name === "lark_read")}));
      } finally { await reports.close(); }
      return { stopReason: "end_turn" };
    }
    const read = await client.callTool({ name: "search", arguments: { query: "设备材料" } });
    const write = await client.callTool({ name: "remember", arguments: { kind: "fact", content: "项目 A 每周二检查。" } });
    if (process.env.OMEM_ARTIFACTS) writeFileSync(join(process.env.OMEM_ARTIFACTS,"核对报告.txt"),"设备材料核对完成");
    await say(JSON.stringify({ read: read.content, writeDenied: !!write.isError }));
  } finally { await client.close(); }
  return { stopReason: "end_turn" };
}

export async function updateBoard({ p, prompt, say, sessions, state }: Scenario): Promise<PromptResponse> {
  const label = /^材料编号 (\w+)$/m.exec(prompt)?.[1];
  if (!label || /任务板 \w+。请对标有/.test(prompt)) {
    const board = /任务板 (\w+)。/.exec(prompt);
    if (board && prompt.includes("材料报告 autoaccept")) {
      const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
      const client = new Client({ name: "board-reviewer", version: "1" });
      await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string,string> }));
      try {
        const decisions = [...prompt.matchAll(/^本轮验收 ID：(wt\w+)$/gm)].map(m => ({ task: m[1], decision: "accept" }));
        const args = { work_id: board[1], decisions };
        const direct = (await client.listTools()).tools.some(t => t.name === "work_review");
        const result = await client.callTool(direct ? { name: "work_review", arguments: args } : { name: "omem_call", arguments: { tool: "work_review", args } });
        if (result.isError) throw new Error(JSON.stringify(result.content));
      } finally { await client.close(); }
    }
    await say("汇总已交付。");
    return { stopReason: "end_turn" };
  }
  if (label === "fail" && state.model === "m1") throw new Error("材料缺失");
  if (label === "permissions") {
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "board-worker", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string,string> }));
    try {
      const listed = (await client.listTools()).tools;
      const offered = listed.map(t => t.name).join(" ") + " " + (listed.find(t => t.name === "omem_call")?.description ?? "");
      await say("工具核对：" + ["dispatch_work","work_status","work_cancel","work_review","run_agent","ask_agent","lark_send","notify","suggest_next","show"].filter(name => new RegExp(`\\b${name}\\b`).test(offered)).join(","));
    } finally { await client.close(); }
  }
  await new Promise(resolve => setTimeout(resolve, label === "slow" ? 30000 : 400));
  await say(label === "longreport" ? "材".repeat(7999) + "📄" + "料".repeat(1000) + "核验依据：材料第九行" + "文".repeat(9000) : "材料报告 " + label);
  return { stopReason: "end_turn" };
}

// 标签页方案走真实 ACP + MCP，故意先交未知编号来检验宿主打回。
export async function planTabs({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  if (prompt.includes("[slow]")) {
    await say("标签页测试运行开始");
    await new Promise(r => setTimeout(r, 30000));
    return { stopReason: "end_turn" as const };
  }
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-tabs", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
    env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    const bad = { groups: [], stash: [], close: [{ tabId: 99999, reason: "测试未知编号" }] };
    const first = await client.callTool({ name: "submit_tab_plan", arguments: bad });
    await say(JSON.stringify({ names, first: first.content, prompt }));
    const plan = prompt.includes("两次都错") ? bad : { groups: [{ title: "项目 A", tabIds: [1, 2] }], close: [], stash: [] };
    await client.callTool({ name: "submit_tab_plan", arguments: plan });
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// FAKE_MODE=work-state: the nightly write-up (agents/work-state-job.ts). It rewrites the work state with
// a 本人补充 of its own (the host keeps the owner's), and nominates missing pages.
export async function reportWorkState({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-work-state", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
    const chat = /src:([A-Za-z0-9_-]+)/.exec(prompt.split("# 事实")[1] ?? "")?.[1];
    const state = prompt.includes("state/work（还没有，提名这页）") ? await call("nominate_distill", {
      kind: "knowledge", conclusion: "退款改造正在联调", detail: "state/work（topic）摘要写退款改造正在联调，下一步对账。", refs: [`src:${chat}`],
    }) : await call("write_page", {
      space: "personal", page: "state/work", title: "工作近况", summary: "本人这几周在推进的事", kind: "topic",
      body: `## 摘要\n\n- 退款改造：接口联调中，下一步对账${chat ? `（[群](src:${chat})）` : ""}\n\n## 在推进的事\n\n### 退款改造\n\n- 目标：上线部分退款\n\n## 本人补充\n\n（整理时写的，应被替换）`,
    });
    const cards = [];
    const moved: string[] = [];
    for (const m of prompt.matchAll(/→ (people\/\S+?)（(已有|提名)[^\n]*（subject (person:[^）\s]+)）/g)) {
      const ref = /src:[A-Za-z0-9_-]+#L\d+/.exec(prompt.slice(m.index))?.[0];
      if (m[2] === "提名") {
        const r = await call("nominate_distill", { kind: "knowledge", conclusion: "常找本人确认退款字段", detail: `${m[1]}（person）记录和本人核对退款字段的分工。`, refs: [ref] });
        cards.push(text(r));
        continue;
      }
      // A card that still says his role (the old way): the role goes to the shared profile with the card's citation, and leaves the card.
      const old = text(await call("read_page", { space: "personal", page: m[1] }));
      const said = /## 团队和角色\n\n(.+?)（\[消息\]\((src:[A-Za-z0-9_-]+#L\d+(?:-L\d+)?)\)）/.exec(old);
      if (said) {
        const r = await call("update_profile", { subject: m[3], aspect: "role", text: said[1], refs: [said[2]] });
        moved.push(r.isError ? text(r) : m[3]);
        if (!r.isError) {
          await call("write_page", { space: "personal", page: m[1], title: m[1].slice(7), kind: "person", summary: "项目 A 后端，常找本人确认退款字段", body: "## 通常找本人要什么\n\n确认退款字段的口径" });
          cards.push(m[1]);
          continue;
        }
      }
      const r = await call("write_page", { space: "personal", page: m[1], title: m[1].slice(7), kind: "person", summary: "项目 A 后端，常找本人确认退款字段", body: `## 团队和角色\n\n项目 A 后端${ref ? `（[消息](${ref})）` : ""}` });
      cards.push(r.isError ? text(r) : m[1]);
    }
    const filled: string[] = [];
    for (const c of (prompt.split("\n# 缺画像的群")[1] ?? "").split("\n# ")[0].matchAll(/chat:(oc_\w+)[^\n]*\n\s+- \[\w+\] [^\n]*?(src:[A-Za-z0-9_-]+#L\d+(?:-L\d+)?)/g)) {
      const r = await call("update_profile", { subject: `chat:${c[1]}`, aspect: "purpose", text: "项目 A 的讨论群", refs: [c[2]] });
      filled.push(r.isError ? text(r) : c[1]);
    }
    await say(`近况已更新 ${JSON.stringify({ state: state.isError ? text(state) : "ok", cards, moved, filled, hasOwner: prompt.includes("## 本人补充（本人手写"), ownerProfile: /# 本人的共享画像（subject person:\S+）/.test(prompt) })}`);
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}
