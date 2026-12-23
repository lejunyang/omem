import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";

/**
 * FAKE_MODE=erase: writes again what rested on something deleted (test/context/erasure/marker.test.ts). FAKE_ERASE_FILE
 * is a JSON file: `log` (where every prompt and every tool result is appended), `leak` (what it writes back the first
 * time, as a model might), `page` and `memory` (what it writes once told). It also touches a paragraph that is not its own.
 */
export async function rewriteErased({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const plan = JSON.parse(readFileSync(process.env.FAKE_ERASE_FILE!, "utf8")) as { log: string; leak: string; page: string; memory: string };
  const log = (entry: Record<string, unknown>) => appendFileSync(plan.log, `${JSON.stringify(entry)}\n`);
  log({ prompt });
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-erase", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: { text?: string }[] };
    const text = (r.content ?? []).map((c) => c.text ?? "").join("");
    log({ tool: name, result: text, error: !!r.isError });
    return { text, error: !!r.isError };
  };
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    if (names.includes("submit_page_check")) {
      await call("submit_page_check", { findings: [], summary: "可以发布" });
    } else if (names.includes("review_memories")) {
      const ids = [...prompt.matchAll(/^- (m\w+) \[/gm)].map((m) => m[1]);
      const give = (content: string) => call("review_memories", { verdicts: ids.map((memory_id) => ({ memory_id, verdict: "rewrite", reason: "按剩下的依据重写", content })) });
      if (!(await give(plan.leak)).text.includes("已经删掉的原文")) throw new Error("写回来的原文没有被拦下");
      // The second would say the same as the first: it goes.
      const same = [...(await give(plan.memory)).text.matchAll(/^(m\w+) .*duplicate/gm)].map((m) => m[1]);
      if (same.length) await call("review_memories", { verdicts: same.map((memory_id) => ({ memory_id, verdict: "retract", reason: "和重写的另一条重复" })) });
    } else {
      const slug = /^页面：(\S+?)「/m.exec(prompt)![1], read = (await call("read_page", { page: slug })).text;
      const body = read.slice(read.indexOf("\n---\n# ") + 7).split("\n").slice(1).join("\n").replace(/^> .*\n/, "").split("\n---\n被")[0].replace("下午三点碰头", "下午三点整碰头");
      const left = new Map([...prompt.matchAll(/^- (<!--erased:[^>]+-->)：剩下的依据是 (\S+)$/gm)].map((m) => [m[1], m[2]]));
      for (const ref of new Set(left.values())) await call("read_source", { source: ref });
      const write = (text: string) => call("write_page", { page: slug, title: "周五", summary: "周五的安排", body: body.split("\n").flatMap((l) => {
        const mark = /<!--erased:[^>]+-->/.exec(l)?.[0];
        return !mark ? [l] : left.has(mark) ? [`${text}[安排](${left.get(mark)})`] : [];
      }).join("\n") });
      if ((await write(plan.leak)).error) await write(plan.page);
    }
    await say("做完了");
  } finally { await client.close(); }
  return { stopReason: "end_turn" };
}
