import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { writeWiki } from "./knowledge.ts";
import type { Scenario } from "./scenario.ts";

/** A page too much like another is refused: each says something of its own. */
const PAGES: Record<string, [title: string, body: string]> = {
  "cases/first": ["买家自己退款", "签收后 7 天内可以自己提退款申请。"], "cases/second": ["过期还想退款", "超过期限的先找主管，见 [[cases/first]]。"],
  "rules/first": ["退款期限怎么算", "从签收那天起算 7 天，之后系统里就没有申请入口了。"], "rules/second": ["谁能批准例外", "例外由主管批准，期限见 [[rules/first]]。"],
  "rules/third": ["大促期间怎么退款", "大促那几天自助入口关着，要退款的请主管登记。"],
  "steps/first": ["提交申请的步骤", "打开订单，选申请退款，写明原因后提交。"], "steps/second": ["转给主管的步骤", "把订单号发给主管，等他在后台放行。"],
};

/** What stands between the marks of a task (src/loops/improve/worlds/wiki/model.ts), by its label. */
const between = (prompt: string, label: string) => new RegExp(`〔\\w+ ${label}〕\\n([\\s\\S]*?)\\n〔\\w+ ${label} 完〕`).exec(prompt)?.[1] ?? "";
const numbered = (text: string) => text.split("\n").map(l => l.replace(/^\d+\. /, ""));

/** The evaluation's judge, by rule: 7 天 is the right answer, a point is in a page that has its number or its 主管. */
function judge(prompt: string) {
  // 留出题演示用固定判卷。第二行同样有“7 天”，却只说例外，不能证明自助期限。
  if (prompt.includes("核对留出题依据。")) {
    const numbers = (label: string, matches: (text: string) => boolean) => [...prompt.matchAll(new RegExp("〔\\w+ " + label + " (\\d+)〕", "g"))]
      .flatMap(([, i]) => matches(between(prompt, label + " " + i)) ? [Number(i)] : []);
    const blocks = numbers("正文", text => text.includes("签收后 7 天内"));
    const lines = JSON.parse(between(prompt, "引文")) as { id: number; text: string }[];
    const evidence = lines.filter(e => e.text === "退款申请签收后 7 天内可以自己提。").map(e => e.id);
    return { blocks, evidence, why: evidence.length ? "第一行写了自助期限" : "引用只说超过期限怎么办" };
  }
  if (prompt.includes("判一道考题的回答")) {
    const answer = between(prompt, "要判的回答");
    return { mark: answer.includes("没有写到") ? "unknown" : answer.includes(/\d+ 天/.exec(between(prompt, "标准答案"))?.[0] ?? "7 天") ? "right" : "wrong", why: "照规则判的" };
  }
  if (prompt.includes("逐条看知识点")) return { points: numbered(between(prompt, "知识点")).map((claim, i) => ({ id: i + 1, in: between(prompt, "页面").includes(/\d+ 天|大促|主管/.exec(claim)?.[0] ?? "没有的") })) };
  const first = /^- (\S+?)「/m.exec(between(prompt, "Wiki 目录"))?.[1];
  return { picks: numbered(between(prompt, "问题")).map((_, i) => ({ id: i + 1, pages: [first] })) };
}

/**
 * FAKE_MODE=wiki-world: a Wiki written from nothing and then examined (test/loops/improve/worlds/wiki/). The outline,
 * the gate and the checker are the `wiki` mode's; the plan is what the outline named besides the sample pages, each page
 * is written under the path it was given, and the organizer gives one folder a name in Chinese. With a question of the
 * exam it reads what it has tools for, and answers with what it read and which tools it was offered.
 *
 * Kept up afterwards: 整理 nominates a page for 例外.md, the planner of nominations plans it, and the linter puts the
 * document's days into the pages that say otherwise and confirms the rest.
 */
export async function wikiWorld(scenario: Scenario): Promise<PromptResponse> {
  const { p, prompt, say, sessions } = scenario, end = { stopReason: "end_turn" as const };
  if (prompt.includes("# 这次做哪一种")) { await say(JSON.stringify(judge(prompt))); return end; }
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-wiki-world", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool(names.includes(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } })).content as { text?: string }[]).map(c => c.text ?? "").join("");
    if (prompt.includes("# 考题\n\n")) {
      const wiki = names.includes("read_page"), question = prompt.slice(prompt.lastIndexOf("# 考题\n\n") + 6);
      const text = [wiki ? `${await call("search", { query: "退款", kinds: ["pages"] })}\n${await call("read_page", { page: "cases/first" })}` : await call("read_source", { source: "README.md", space: "materials" }), names.includes("recall") ? await call("recall", { query: question }) : ""].join("\n");
      const days = /(\d+) 天/.exec(text)?.[1];
      await say(`${question.includes("几天") && days ? `签收后 ${days} 天内` : "资料里没有写到"}\n\n工具：${names.toSorted().join("、")}`);
      return end;
    }
    if (prompt.includes("\n新进入的材料：\n")) {
      const text = await call("read_source", { source: "例外.md" });
      if (text.includes("大促")) await call("nominate_distill", { kind: "knowledge", conclusion: "大促期间不能自己退款，由主管登记", detail: "写一页大促期间怎么退款：自助入口关着，由主管登记后处理。", refs: ["src:例外.md#L1-L1"] });
      await call("stay_quiet", { reason: "读完了" });
      await say("整理完了");
      return end;
    }
    const base = async (page: string) => /页面修订 (p\w+)/.exec(await call("read_page", { page }))?.[1];
    if (names.includes("confirm_page")) {
      const days = /(\d+) 天/.exec(await call("read_source", { source: "README.md" }))?.[1];
      for (const [, slug] of prompt.matchAll(/^- (\S+?\/\S+?)：/gm)) {
        const [title, body] = PAGES[slug] ?? PAGES[slug.replace("规则/", "rules/").replace("steps/主管/", "steps/")], stale = /(\d+) 天/.exec(body);
        if (!stale || stale[1] === days) await call("confirm_page", { page: slug });
        else await call("write_page", { base: await base(slug), page: slug, title, kind: "guide", summary: `${title}看这里`, body: `${body.replace("7 天", `${days} 天`)}[退款说明](src:README.md#L1-L1)`, reason: "期限改了" });
      }
      await say("都看过了");
      return end;
    }
    if (names.includes("settle_nominations")) {
      const ids = [...new Set(prompt.match(/\bdn[0-9a-z]+/g) ?? [])], folder = /^- 规则\/(?:first|second)「/m.test(await call("list_pages", {})) ? "规则" : "rules";
      await call("settle_nominations", { items: ids.map(id => ({ id, decision: "page", page: `${folder}/third`, note: "" })) });
      await say(await call("submit_plan", { pages: [{ slug: `${folder}/third`, section: "rules", title: "大促期间怎么退款", who: "值班的人", kind: "guide", question: "大促期间怎么退款", outline: "照栏目的模板写", entry_points: ["例外.md"] }] }));
      return end;
    }
    if (names.includes("submit_plan") && !names.includes("submit_outline")) {
      const pages = [...prompt.matchAll(/^- (([a-z]+)\/second)「(.+?)」：(.+)$/gm)].map(([, slug, section, title, who]) => ({ slug, section, title, who, kind: "guide", question: who, outline: "照栏目的模板写", entry_points: [prompt.includes("materials") ? "materials:README.md" : "README.md"] }));
      await say(await call("submit_plan", { pages }));
      return end;
    }
    if (names.includes("submit_organization")) {
      const batch = /批次码 ([0-9a-f]{12})/.exec(prompt)?.[1];
      const pages = [...prompt.matchAll(/^(\d+)\. (\S+?)「/gm)];
      const group = (move: boolean) => pages.filter(([, , slug]) => (slug === "steps/second") === move).map(([, n]) => Number(n));
      const moved = group(true), kept = group(false);
      await say(await call("submit_organization", { batch,
        groups: moved.length ? [{ pages: moved, section: "steps", folder: "主管", reason: "另列转交步骤" }] : [],
        keep: kept.length ? [{ pages: kept, reason: "保留已有入口" }] : [] }));
      return end;
    }
    if (names.includes("move_page")) {
      await say(await call("move_page", { moves: [{ from: "rules/", to: "规则/" }], reason: "目录名用中文" }));
      return end;
    }
    const page = /^页面：(\S+?)「/m.exec(prompt)?.[1];
    if (page && names.includes("write_page")) {
      const [title, body] = PAGES[page.replace("规则/", "rules/").replace("steps/主管/", "steps/")];
      if (process.env.FAKE_MISQUOTE && page === "cases/first") {
        await say(await call("write_page", { base: await base(page), page, title, kind: "guide", summary: title, body: "签收后 7 天内，买家可以自己申请退款。[退款说明](src:README.md#L2-L2)" }));
        return end;
      }
      await say(await call("write_page", { base: await base(page), page, title, kind: "guide", summary: `${title}看这里`, body: `${body}${page.endsWith("third") ? "[例外](src:例外.md#L1-L1)" : `[退款说明](src:README.md#${page.endsWith("first") ? "L1-L1" : "L2-L2"})`}` }));
      return end;
    }
  } finally { await client.close(); }
  return writeWiki(scenario);
}
