import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { RequestError } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";

// FAKE_MODE=first-look (test/loops/rules/first-look.test.ts): the fast first look hands in what the message asks
// for — “[answered]”, “[owner]”, else escalate; “[slow]” never answers (the budget runs out), “[none]”
// ends without a hand-in, “[fail]” fails the turn. Any other task (a deep run, a 关注's batch) answers
// with what of the first look's work reached it. FAKE_MODE=mention answers 有人找你's fast look the same way.
export async function firstLook({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  if (process.env.FAKE_PROMPT_FILE) appendFileSync(process.env.FAKE_PROMPT_FILE, JSON.stringify(prompt) + "\n");
  if (!prompt.includes("# 帮你回复：")) {
    await say(`深查结论 ${JSON.stringify({ probe: /PROBE-OUT:\w+/.test(prompt), look: prompt.includes("快速结论"), material: prompt.includes("帮你回复已经做的") || prompt.includes("帮你回复看了这"), outputs: prompt.includes("前面的步骤拿到的") })}`);
    return { stopReason: "end_turn" as const };
  }
  if (prompt.includes("[fail]")) throw RequestError.internalError({ details: "fake first look failed" });
  if (prompt.includes("[slow]")) {
    // How far it got is what a stronger model takes over from (rules/first-look.ts partialWork).
    await say("先查名单库里有没有这个 UID");
    await new Promise((r) => setTimeout(r, 30_000));
    return { stopReason: "end_turn" as const };
  }
  if (prompt.includes("[none]")) {
    await say("看完了");
    return { stopReason: "end_turn" as const };
  }
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-first-look", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    const outcome = prompt.includes("[answered]") ? "answered" : prompt.includes("[owner]") ? "owner" : prompt.includes("[quiet]") ? "quiet" : "escalate";
    const seen = /PROBE-OUT:(\w+)/.exec(prompt)?.[1];
    // FAKE_LOOK_OPTIONS (JSON): an owner outcome's choices (有人找你: they become the card's buttons); FAKE_LOOK_POINT: the title's sentence.
    const r = await call("first_look_outcome", { outcome, text: `快速结论 ${outcome}${seen ? ` 看到 ${seen}` : ""}`, ...(outcome === "answered" ? { evidence: "预查输出第一行" } : {}), ...(outcome === "escalate" ? { next: "查日志" } : {}),
      ...(process.env.FAKE_LOOK_POINT ? { point: process.env.FAKE_LOOK_POINT } : {}), ...(outcome === "owner" && process.env.FAKE_LOOK_OPTIONS ? { options: JSON.parse(process.env.FAKE_LOOK_OPTIONS) } : {}) });
    if (r.isError) throw new Error(JSON.stringify(r.content));
    await say("已交");
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// FAKE_MODE=mention: someone looking for the owner (mentions/mentions.ts). The triage on the general model
// answers FAKE_TRIAGE (JSON); a short reminder's point is FAKE_POINT; a handling reads the cited line,
// replies to the asker when it may (FAKE_REPLY), then hands in the reminder (mention_result; with
// FAKE_DECIDE, JSON, something for the owner to decide; FAKE_LATER: for the day's summary;
// FAKE_MENTION=plain: it only writes its answer, as handlers did before the hand-in; =notify: it calls notify, as an older Agent 档案 does) — or stays quiet
// (FAKE_MENTION=quiet), or says nothing (=silent). After the owner decided (“本人定了”) it hands in what it did.
// FAKE_TRACK (JSON): where the matter stands afterwards (track_problem); a follow-up of it
// (“你在跟的问题有了动静”) tracks FAKE_TRACK_NEXT instead and writes a short reminder.
export async function handleMention({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  if (prompt.includes('只输出 JSON：{"action"')) {
    await say(process.env.FAKE_TRIAGE ?? '{"action":"handle","what":"问退款口径","handler":"assistant","urgency":"normal","canProgress":true,"reason":"在问一个能查的问题"}');
    return { stopReason: "end_turn" as const };
  }
  if (prompt.includes("只输出这一句")) {
    await say(process.env.FAKE_POINT ?? "约周五下午评审，要你到场");
    return { stopReason: "end_turn" as const };
  }
  if (process.env.FAKE_PROMPT_FILE) appendFileSync(process.env.FAKE_PROMPT_FILE, JSON.stringify(prompt) + "\n");
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-mention", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    const ref = /src:[A-Za-z0-9_-]+#L\d+/.exec(prompt)?.[0];
    const read = ref ? await call("read_source", { source: ref.slice(4).split("#")[0] }) : null;
    if (prompt.includes("你在跟的问题有了动静") && process.env.FAKE_TRACK_NEXT) {
      const tracked = await call("track_problem", JSON.parse(process.env.FAKE_TRACK_NEXT));
      await say(`跟进：${((tracked.content as { text?: string }[])[0]?.text ?? "")}`);
      return { stopReason: "end_turn" as const };
    }
    if (process.env.FAKE_MENTION === "quiet") {
      if (process.env.FAKE_REPLY) await call("reply_to_asker", { text: process.env.FAKE_REPLY });
      await call("stay_quiet", { reason: "群里已经有人回答了" });
      await say("不用提醒");
      return { stopReason: "end_turn" as const };
    }
    if (process.env.FAKE_MENTION === "silent") return { stopReason: "end_turn" as const };
    const replied = process.env.FAKE_REPLY ? await call("reply_to_asker", { text: process.env.FAKE_REPLY }) : null;
    const said = replied ? ((replied.content as { text?: string }[])[0]?.text ?? "") : "";
    if (process.env.FAKE_TRACK) {
      const tracked = await call("track_problem", JSON.parse(process.env.FAKE_TRACK));
      if (tracked.isError) throw new Error(JSON.stringify(tracked.content));
    }
    const found = `小王要退款金额的算法，案例页写明只退未发货的行。${read && !read.isError ? "（读了材料）" : ""}${said ? `\n\n回复：${said}` : ""}`;
    // An Agent 档案 written before the hand-in existed: it tells the owner with notify, as it used to.
    if (process.env.FAKE_MENTION === "notify") {
      const told = await call("notify", { title: "小王问退款口径：按未发货行算，可以直接回", body: `${found}\n\n[原消息](${ref})`, source_refs: [ref] });
      if (told.isError) throw new Error(JSON.stringify(told.content));
      await say(JSON.stringify(told.content).includes("mention_result") ? "已通知" : "notify 没有提示改用 mention_result");
      return { stopReason: "end_turn" as const };
    }
    if (process.env.FAKE_MENTION === "plain") {
      await say(`---\n\n小王问退款口径：按未发货行算，可以直接回\n\n${found}\n\n[原消息](${ref})`);
      return { stopReason: "end_turn" as const };
    }
    const decidedNow = prompt.includes("本人定了") || prompt.includes("要本人定的已经定了");
    const handed = await call("mention_result", decidedNow
      ? { point: "照你定的做完了", body: `做完了：${/本人选了「([^」]+)」/.exec(prompt)?.[1] ?? /回答的是：(.+)/.exec(prompt)?.[1] ?? ""}` }
      : { point: "退款按未发货行算，可以直接回", body: found, ...(process.env.FAKE_DECIDE ? { decide: JSON.parse(process.env.FAKE_DECIDE) } : {}), ...(process.env.FAKE_LATER ? { later: true } : {}) });
    if (handed.isError) throw new Error(JSON.stringify(handed.content));
    await say("已交");
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// FAKE_MODE=aware (test/loops/chat/awareness.test.ts): the task is a script. `@wait <file>` writes <file>.ready and
// waits for <file> (the test speaks as the owner meanwhile); `@call <tool> <json>` calls an omem tool and
// logs its result to FAKE_TOOL_LOG. Then it answers FAKE_ANSWER. The check before posting (“# 发出前复核”)
// is answered with a rewritten conclusion, or with stay_quiet when FAKE_AWARE_QUIET is set.
export async function awareness({ p, prompt, say, conn, sessions }: Scenario): Promise<PromptResponse> {
  if (process.env.FAKE_PROMPT_FILE) appendFileSync(process.env.FAKE_PROMPT_FILE, JSON.stringify(prompt) + "\n");
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-aware", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
      const text = (r.content as { text?: string }[]).map((c) => c.text ?? "").join("");
      if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ name, text, isError: !!r.isError }) + "\n");
      return text;
    };
    if (process.env.FAKE_ITEM_COMMANDS) {
      for (const command of JSON.parse(process.env.FAKE_ITEM_COMMANDS) as string[][]) {
        const { outcome } = await conn.requestPermission({ sessionId: p.sessionId,
          toolCall: { toolCallId: `item-${command.join("-")}`, kind: "execute", rawInput: { command } },
          options: [{ kind: "allow_once", optionId: "yes", name: "allow" }, { kind: "reject_once", optionId: "no", name: "reject" }] });
        if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ command, outcome }) + "\n");
        if (process.env.FAKE_ITEM_EXECUTE) {
          const step_id = [...prompt.matchAll(/（step_id: ([^\s）]+)）/g)].at(-1)?.[1];
          if (!step_id) throw Error("执行轮没有收到要写回的步骤");
          const allowed = outcome.outcome === "selected" && outcome.optionId === "yes";
          await call("submit_item_step", { step_id, execution_status: allowed ? "executed" : "failed", result: allowed ? "已核对：示例单 A-17 已转为待复测" : "命令未获批准", refs: [] });
        }
      }
    }
    if (process.env.FAKE_ITEM_STEP) {
      if (direct.has("lark_send")) throw Error("接手调查不能直接发送飞书消息");
      await call("submit_item_step", JSON.parse(process.env.FAKE_ITEM_STEP));
    }
    if (prompt.includes("# 发出前复核")) {
      if (process.env.FAKE_AWARE_QUIET) {
        await call("stay_quiet", { reason: "本人已经处理了" });
        await say("已结束");
      } else await say("复核后的结论：本人已经补充了，按本人说的办");
      return { stopReason: "end_turn" as const };
    }
    for (const line of prompt.split("\n")) {
      const wait = /^@wait (\S+)$/.exec(line.trim());
      if (wait) {
        writeFileSync(`${wait[1]}.ready`, "1");
        while (!existsSync(wait[1])) await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      const c = /^@call (\S+) (.*)$/.exec(line.trim());
      if (c) await call(c[1], JSON.parse(c[2]));
    }
    await say(process.env.FAKE_ANSWER ?? "结论：要本人看一下");
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}
