import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";

const RULE = /([^\s：:，]+)定在([^，。\n]+)/;
const letters = (s: string) => [...s.replace(/[，。；：\s]/g, "")].sort().join("");

/**
 * FAKE_MODE=memory: a sentence “X 定在 Y” is worth remembering and nothing else is (test/loops/improve/worlds/memory).
 * 整理 writes it down, or corrects the memory of X that says otherwise; the reviewer holds each memory against the lines
 * it cites; asked from memory it says what it finds, or that it does not know.
 */
export async function rememberRules({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-memory", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
  const direct = new Set((await client.listTools()).tools.map(t => t.name));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } })) as { isError?: boolean; content?: { text?: string }[] };
    const text = (r.content ?? []).map(c => c.text ?? "").join("");
    if (r.isError) throw new Error(`${name}：${text}`);
    return text;
  };
  /** The lines of a source with their numbers. */
  const lines = async (source: string) => [...(await call("read_source", { source })).matchAll(/^ *(\d+)│(.*)$/gm)].map(m => ({ n: Number(m[1]), text: m[2] }));
  try {
    if (prompt.includes("待复核的")) {
      const entries = [...prompt.matchAll(/^- (m\w+) \[\w+\] (.+)\n  来源：src:([\w-]+)#L(\d+)/gm)].map(m => ({ id: m[1], text: m[2], source: m[3], line: Number(m[4]) }));
      const right = await Promise.all(entries.map(async e => (await lines(e.source)).find(l => l.n === e.line)!.text));
      const same = (a: string, b: string) => letters(a) === letters(b), kept: string[] = [];
      await call("review_memories", { verdicts: entries.map((e, i) => {
        if (same(e.text, right[i]) && !kept.some(k => same(k, e.text))) { kept.push(e.text); return { memory_id: e.id, verdict: "keep", reason: "和原文一致" }; }
        const said = same(e.text, right[i]) || entries.some((x, j) => j !== i && same(x.text, right[i]));
        return said ? { memory_id: e.id, verdict: "retract", reason: "另一条已经说清楚了" } : { memory_id: e.id, verdict: "rewrite", reason: "和原文对不上", content: right[i] };
      }) });
      await say("复核完了");
    } else if (prompt.includes("只凭记忆回答")) {
      const question = /## 本人刚发来的消息\n\n([^\n]+)/.exec(prompt)![1], about = /^(.+?)定在/.exec(question)?.[1] ?? question;
      await say(new RegExp(`${about}定在[^，。\\n]+`).exec(await call("recall", {}))?.[0] ?? "记忆里没有，不知道。");
    } else {
      for (const [, source, about] of prompt.matchAll(/^- 材料 ([\w-]+)：(.*)$/gm)) for (const { n, text } of await lines(source)) {
        const rule = RULE.exec(text);
        if (!rule || n < Number(/新内容从第 (\d+) 行开始/.exec(about)?.[1] ?? 1)) continue;
        const now = { content: `${rule[1]}定在${rule[2]}。`, source_refs: [`src:${source}#L${n}-L${n}`] }, had = new RegExp(`^- (m\\w+) .*${rule[1]}定在([^，。\\n]+)`, "m").exec(await call("recall", {}));
        if (!had) await call("remember", { kind: "agreement", ...now });
        else if (had[2] !== rule[2]) await call("supersede", { memory_id: had[1], reason: "改了", ...now });
      }
      await say("整理完了");
    }
  } finally { await client.close(); }
  return { stopReason: "end_turn" };
}
