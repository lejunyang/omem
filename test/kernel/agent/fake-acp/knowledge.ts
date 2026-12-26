import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";

// FAKE_MODE=eval: the evaluation set (test/loops/improve/evals.test.ts). A judging task is answered by rule: an
// answer that says “新做法” meets every point and wins a comparison. Anything else is a question:
// it searches, then does what FAKE_EVAL_PLAN (or the file FAKE_EVAL_PLAN_FILE) says — read a source, call other omem tools, run
// `acmectl` — and answers with what each gave (and “新做法” when the task carries that note).
export async function evaluate({ p, prompt, say, conn, sessions }: Scenario): Promise<PromptResponse> {
  if (process.env.FAKE_EVAL_USAGE) await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "usage_update", used: prompt.includes("# 帮查任务\n") ? 30 : 50, size: 1000 } });
  if (prompt.includes("# 这次做哪一种")) {
    // The role's own text names both kinds of task: read only the task, which starts at the question.
    const mode = prompt.slice(prompt.lastIndexOf("# 这次做哪一种"));
    if (mode.includes("判原问答最早") || mode.includes("判最后一轮")) {
      const turns = prompt.split(/^## 第 \d+ 轮$/m).slice(1);
      const solved = (turn: string) => turn.split("\n\n助理：").at(-1)?.includes("已确认出库");
      const first = turns.findIndex(solved);
      await say(mode.includes("判原问答最早") ? (first < 0 ? "未查到" : String(first + 1)) : solved(turns.at(-1) ?? "") ? "已查到" : "未查到");
      return { stopReason: "end_turn" };
    }
    const task = prompt.slice(prompt.lastIndexOf("# 问题（"));
    const section = (title: string) => task.split(`# ${title}\n\n`)[1]?.split(/\n\n# /)[0] ?? "";
    const good = (text: string) => text.includes("新做法");
    if (section("这次做哪一种").includes("逐条判要点")) {
      const ids = [...section("评分要点").matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      const answer = section("要判的回答");
      await say(JSON.stringify({ points: ids.map((id, i) => ({ id, verdict: good(answer) ? "met" : i === 0 ? "partial" : "missed", reason: good(answer) ? "用了新做法" : "没有用新做法" })), note: "" }));
    } else {
      const [first, second] = [section("甲的回答"), section("乙的回答")];
      const round = (text: string) => Number(/共答了 \d+ 轮，第 (\d+) 轮查到/.exec(text)?.[1] ?? Infinity);
      const [x, y] = [round(first), round(second)];
      const [a, b] = [good(first), good(second)];
      await say(JSON.stringify(x !== y ? { better: x < y ? "甲" : "乙", reason: "这一份更早查到" } : { better: a === b ? "平" : a ? "甲" : "乙", reason: a === b ? "两份差不多" : "这一份用了新做法" }));
    }
    return { stopReason: "end_turn" };
  }
  const plan = JSON.parse(process.env.FAKE_EVAL_PLAN_FILE ? readFileSync(process.env.FAKE_EVAL_PLAN_FILE, "utf8") : process.env.FAKE_EVAL_PLAN ?? "{}") as { read?: string; calls?: { tool: string; args?: Record<string, unknown> }[]; commands?: string[][]; cite?: string; pair?: { read: string; calls?: { tool: string; args?: Record<string, unknown> }[]; delay?: number; afterAnswers?: number; workerDelay?: number; fail?: boolean } };
  // afterAnswers: the scout notes only once this many worker answers are in (each answer adds a line), so its note is late by construction rather than by timing.
  const answersFile = process.env.FAKE_EVAL_PLAN_FILE ? `${process.env.FAKE_EVAL_PLAN_FILE}.answers` : null;
  const message = /本人（[^）]*）：([^\n]*)/.exec(prompt.slice(prompt.lastIndexOf("# 本人新消息")))?.[1] ?? /# 任务\n\n([^\n]*)/.exec(prompt)?.[1] ?? "hello";
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const env = { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string>;
  const client = new Client({ name: "fake-eval", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env }));
  const listed = (await client.listTools()).tools.map((t) => t.name);
  let reminded = prompt.includes("# Pair 晚到的提醒");
  const call = async (tool: string, args: Record<string, unknown>) => {
    const r = (await client.callTool(listed.includes(tool) ? { name: tool, arguments: args } : { name: "omem_call", arguments: { tool, args } })) as { isError?: boolean; content?: { text?: string }[] };
    const text = `${r.isError ? "ERR " : ""}${(r.content ?? []).map((c) => c.text ?? "").join("")}`;
    reminded ||= text.includes("Pair 查到可能相关的");
    return text;
  };
  if (prompt.includes("# 帮查任务\n")) {
    try {
      await call("pair_progress", {});
      if (plan.pair?.delay) await new Promise(r => setTimeout(r, plan.pair!.delay));
      for (const until = Date.now() + 30_000; plan.pair?.afterAnswers && answersFile && Date.now() < until;) {
        if ((existsSync(answersFile) ? readFileSync(answersFile, "utf8").split("\n").filter(Boolean).length : 0) >= plan.pair.afterAnswers) break;
        await new Promise(r => setTimeout(r, 50));
      }
      if (plan.pair?.fail) throw new Error("fake scout failed");
      for (const c of plan.pair?.calls ?? []) await call(c.tool, c.args ?? {});
      if (plan.pair?.read) {
        await call("read_source", { source: plan.pair.read });
        const note = await call("pair_note", { ref: `src:${plan.pair.read}`, why: "用新做法回答", quote: "新做法" });
        if (note.startsWith("ERR")) throw new Error(note);
      }
      await say("帮查完成");
    } finally { await client.close(); }
    return { stopReason: "end_turn" };
  }
  const out: string[] = [`search=${(await call("search", { query: message })).slice(0, 40).replace(/\n/g, " ")}`];
  if (plan.pair?.workerDelay) {
    await new Promise(r => setTimeout(r, plan.pair!.workerDelay));
    await call("recall", { query: message });
  }
  if (plan.read) out.push(`read=${(await call("read_source", { source: plan.read })).replace(/\n/g, " ⏎ ").slice(0, 400)}`);
  for (const c of plan.calls ?? []) out.push(`${c.tool}=${(await call(c.tool, c.args ?? {})).replace(/\n/g, " ").slice(0, 120)}`);
  await client.close();
  for (const args of plan.commands ?? []) {
    const r = await new Promise<string>((done) => execFile("acmectl", args, { encoding: "utf8", env: { ...process.env } }, (e, stdout, stderr) => done(`${(e as { code?: number } | null)?.code ?? 0}:${stdout.trim()}${stderr.trim() ? ` !${stderr.trim()}` : ""}`)));
    out.push(`acmectl ${args.join(" ")}=${r}`);
  }
  const turn = /这是第 (\d+) 轮。/.exec(prompt)?.[1];
  const solveOn = /在第 (\d+) 轮得出结论/.exec(prompt)?.[1];
  if (turn && turn === solveOn) out.push("已确认出库");
  await say(`${out.join("\n")}${plan.cite ? `\n依据：[约定](${plan.cite})` : ""}${(prompt.includes("用新做法回答") || reminded) ? `\n新做法${reminded && plan.pair?.read ? ` [提醒出处](src:${plan.pair.read}#L1-L1)` : ""}` : ""}`);
  if (plan.pair?.afterAnswers && answersFile) appendFileSync(answersFile, "answered\n");
  return { stopReason: "end_turn" };
}

// Replay tests: prefer the arm that read the candidate, consistently in both blind orders.
export async function judgeReplay({ prompt, say }: Scenario): Promise<PromptResponse> {
  const first = prompt.split("# 甲的回答\n\n")[1]?.split("# 乙的回答")[0] ?? "";
  const win = !process.env.FAKE_REPLAY_RESULT || readFileSync(process.env.FAKE_REPLAY_RESULT, "utf8").trim() !== "loss";
  const candidateFirst = first.includes("候选技能已读");
  await say(JSON.stringify({ better: candidateFirst === win ? "甲" : "乙", reason: "比较两份回答", taskType: "事实查询" }));
  return { stopReason: "end_turn" };
}

export async function writeWiki({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-wiki", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    // The page's checker (src/context/wiki/verify.ts). FAKE_WIKI_CHECK_FILE holds how it judges: pass (default),
    // once (one finding in the first round, none after), always (a finding every round), unsure (the first round finds
    // something nobody is sure of: it should leave the page and become one of its open questions), find <text> (one finding on
    // the line of the draft that has the text, if any does), nothing (it ends
    // without a conclusion), nothing-once (the same, until it is told so and asked again), fresh (a new finding each round).
    const control = (env: string, fallback: string) => (process.env[env] && existsSync(process.env[env]!) ? readFileSync(process.env[env]!, "utf8").trim() : fallback);
    if (names.includes("submit_level_check") && prompt.includes("定级抽检：")) {
      const mode = control("FAKE_WIKI_CHECK_FILE", "pass");
      const checked = mode === "nothing" ? null : await call("submit_level_check", {
        verdict: mode === "level-wrong" ? "wrong" : mode === "level-unsure" ? "unchecked" : "ok",
        ...(mode === "level-wrong" ? { suggestedLevel: "normal" } : {}), reason: "示例材料仍有日常使用价值",
      });
      await say(JSON.stringify({ prompt, checked }));
      return { stopReason: "end_turn" as const };
    }
    // Whether a new page should be a page of its own (src/context/wiki/outline/gate.ts): always yes.
    if (names.includes("submit_page_gate")) {
      const gated = await call("submit_page_gate", { verdict: "keep", reason: "值班的人会来查" });
      await say(JSON.stringify({ prompt, names, gated }));
      return { stopReason: "end_turn" as const };
    }
    if (names.includes("submit_page_check")) {
      const mode = control("FAKE_WIKI_CHECK_FILE", "pass");
      if (mode === "nothing" || (mode === "nothing-once" && !prompt.includes("上一次核对结束时没有交结论"))) { await say("没有提交核对结论"); return { stopReason: "end_turn" as const }; }
      const round = Number(/第 (\d+) 轮核对/.exec(prompt)?.[1] ?? 1);
      const finding = { quote: "示例正文", kind: "negative", impact: "wrong", problem: "说没有转写，材料里有转写", basis: "materials:README.md 第 1 行", fix: "删掉这句" };
      const unsure = { quote: "上限待确认", kind: "unsure", problem: "退款上限没查清，写成了待确认", basis: "材料里没有上限", fix: "从页面拿掉", question: "A 业务的退款上限是多少？" };
      const sameMistake = mode === "corrections" && /## 草稿全文\s+[^#]*错误样本/.test(prompt);
      const spot = mode.startsWith("find ") ? (/## 草稿全文\n\n([\s\S]*?)\n\n## 草稿引用的材料行/.exec(prompt)?.[1] ?? "").split("\n").find(line => line.includes(mode.slice(5))) : undefined;
      const findings = spot ? [{ ...finding, quote: spot, kind: "cite", problem: "和材料对不上" }] : sameMistake ? [finding] : mode === "cite" ? [{ ...finding, kind: "cite" }] : mode === "fresh" ? [{ ...finding, quote: `第 ${round} 轮新看到的一句` }] : mode === "always" || (mode === "once" && round === 1) ? [finding] : mode === "unsure" && round === 1 ? [unsure] : [];
      const checked = await call("submit_page_check", { findings, summary: findings.length ? "有一处不属实" : "可以发布" });
      await say(JSON.stringify({ prompt, checked, round }));
      return { stopReason: "end_turn" as const };
    }
    // A writer told what the checker found: it revises the page. FAKE_WIKI_WRITE_FILE=skip: it writes nothing.
    const writeMode = control("FAKE_WIKI_WRITE_FILE", "write");
    if (writeMode === "insufficient" || (writeMode === "insufficient-after-check" && prompt.includes("核对角色看了你提交的页面"))) {
      await call("stay_quiet", { reason: "材料缺少退款上限的正式规定。" });
      await say("已结束");
      return { stopReason: "end_turn" as const };
    }
    if (!names.includes("submit_plan") && writeMode === "skip") {
      await say(JSON.stringify({ prompt, skipped: true }));
      return { stopReason: "end_turn" as const };
    }
    // An investigation of open questions (wiki-resolve): it settles the first one itself, the material has no answer for the rest.
    if (prompt.includes("个未决问题（写作时拿不准、没有写进页面的）。逐条查一遍")) {
      const ids = [...prompt.matchAll(/^- (wq[\w-]+)：/gm)].map((m) => m[1]);
      const settled = [];
      for (const [i, id] of ids.entries())
        settled.push(await call("settle_wiki_question", i === 0 ? { id, outcome: "resolved", note: "代码里查到了，写进了页面" } : { id, outcome: "needs-owner", importance: 3, note: "材料和代码里都没有" }));
      await say(JSON.stringify({ prompt, settled }));
      return { stopReason: "end_turn" as const };
    }
    // A page sent back for a few places only (src/context/wiki/local-edit.ts): the whole page is refused, the places are taken.
    if (prompt.includes("只改下面指出的几处")) {
      const now = prompt.split("页面现在的正文：\n\n")[1] ?? "", quoted = /“([^”]+)”：/.exec(prompt)?.[1] ?? "", old = quoted && now.includes(quoted) ? quoted : now.split("\n")[0];
      const spots = { page: /页面：([^\s「]+)「/.exec(prompt)?.[1] ?? "", old };
      const whole = await call("write_page", { page: spots.page, title: "整页重写", summary: "整页", body: "整页重写了" });
      const written = await call("write_page", { page: spots.page, edits: [{ old, new: old.includes("错误样本") ? "示例正文" : `${old}（已按抽检改）` }] });
      await say(JSON.stringify({ prompt, whole, written }));
      return { stopReason: "end_turn" as const };
    }
    if (prompt.includes("核对角色看了你提交的页面")) {
      const written = await call("write_page", { page: /页面 ([^\s「]+)「/.exec(prompt)?.[1] ?? "overview", title: "概览", kind: "guide", summary: "示例说明", body: "示例正文（已按核对改）[材料](src:README.md#L1-L1)" });
      await say(JSON.stringify({ prompt, revised: true, written }));
      return { stopReason: "end_turn" as const };
    }
    // A space with neither outline nor pages (src/context/wiki/outline/): three sections, two pages planned in each; the plan after it follows them.
    if (names.includes("submit_outline")) {
      const outline = await call("submit_outline", { questions: ["主要写给谁看？"], sections: ["cases", "rules", "steps"].map(id => ({ id, name: `栏目 ${id}`, answers: `${id} 怎么查`, collect: "定下来的做法", skip: "没有结论的讨论", readers: ["值班的人"], when: `问到 ${id}`, folder: id, body: "## 做法\n\n（一步一条）",
        pages: ["first", "second"].map(n => ({ slug: `${id}/${n}`, title: `${id} ${n}`, who: `值班的人来查 ${id}` })) })) });
      await say(JSON.stringify({ prompt, outline }));
      return { stopReason: "end_turn" as const };
    }
    const sections = names.includes("submit_plan") ? [...prompt.matchAll(/^### ([a-z0-9-]+)「/gm)].map(m => m[1]) : [];
    if (sections.length) {
      const planned = await call("submit_plan", { skipped: [{ topic: "某次讨论的经过", to: "source", reason: "原文直接查就行" }],
        pages: sections.map(id => ({ slug: `${id}/first`, title: `${id} first`, kind: "guide", section: id, who: `值班的人来查 ${id}`, question: `${id} 怎么查？`, outline: "照栏目的模板写", entry_points: ["materials:README.md"] })) });
      await say(JSON.stringify({ prompt, planned }));
      return { stopReason: "end_turn" as const };
    }
    const read = await call("list_sources", { space: "materials" });
    const blockedRead = await call("list_sources", { space: "excluded" });
    const blockedWrite = await call("write_page", { space: "materials", page: "forbidden", title: "禁止", summary: "禁止", body: "禁止" });
    const planner = names.includes("submit_plan");
    if (planner) await call("submit_plan", { pages: [{ slug: "overview", title: "概览", kind: "guide", question: "如何开始？", outline: "以示例说明", entry_points: ["materials:README.md"] }] });
    // FAKE_WIKI_WRITE_FILE=long: the first version is far too long; questions: it hands in one question it left out.
    const evidenceRun = !planner && /run:(r[a-z0-9]+)/.exec(prompt)?.[1];
    const body = planner ? "- [[overview|概览]]" : writeMode === "long" ? "这一段讲退款的一个步骤。".repeat(700)
      : writeMode === "corrections" ? "示例正文" : evidenceRun ? "先查退款单状态。[材料](src:README.md#L1-L1)" : "示例正文[材料](src:README.md#L1-L1)";
    const evidence = evidenceRun && names.includes("read_run") ? await call("read_run", { run_id: evidenceRun, call: 1 }) : undefined;
    const target = writeMode === "corrections" || evidenceRun ? /^页面：([^「]+)「/m.exec(prompt)?.[1] ?? "overview" : "overview";
    const written = await call("write_page", { page: planner ? "index" : target, title: planner ? "目录" : evidenceRun ? "退款查询" : "概览", kind: planner ? "index" : "guide", summary: "示例说明", body, ...(writeMode === "questions" && !planner ? { questions: ["退款是原路退回还是退到余额？"] } : {}) });
    await say(JSON.stringify({ prompt, read, blockedRead, blockedWrite, written, ...(evidenceRun ? { evidence, names } : {}) }));
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// FAKE_MODE=archive: the archivist (src/context/sources/intake/homing.ts). It reads the candidates and their
// evidence from the task: every fact pointing at one business space files it there, none keeps it
// personal, facts pointing at several leave it to the owner with those spaces as candidates.
export async function archive({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-archive", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    type Cand = { id: string; hash: string; evidence?: { wiki?: { kbSpace?: string }; siblings?: { space: string }[]; citedBy?: { space: string }[]; linkedIn?: { space: string | null }[] }; again?: string };
    const judge = async (c: Cand) => {
      const e = c.evidence ?? {};
      const spaces = new Set([e.wiki?.kbSpace, ...(e.siblings ?? []).map((s) => s.space), ...(e.citedBy ?? []).map((s) => s.space), ...(e.linkedIn ?? []).map((s) => s.space)].filter((s): s is string => !!s && !s.startsWith("personal")));
      const args = spaces.size === 1
        ? { space: [...spaces][0], verdict: "business", reason: "旁证都指向这个空间" }
        : spaces.size ? { space: "personal", verdict: "unsure", candidates: [...spaces], reason: "旁证指向不同空间" } : { space: "personal", verdict: "personal", reason: "没有旁证，正文是个人内容" };
      const r = await call("classify_source", { source_id: c.id, hash: c.hash, ...args });
      return { id: c.id, again: c.again ?? null, evidence: Object.keys(e), ...args, error: r.isError ? r.content : null };
    };
    // A 整理 run with material to judge (src/context/sources/intake/ingest-homing.ts): it tries to write about the
    // first before judging, judges each, then writes about each (refused for what went elsewhere).
    const home = prompt.search(/归属待判断（\d+ 份）/);
    if (home >= 0) {
      const lines = prompt.slice(home).split("\n").slice(1);
      const stop = lines.findIndex((l) => !l.startsWith("{"));
      const cands = lines.slice(0, stop < 0 ? undefined : stop).map((l) => JSON.parse(l) as Cand);
      const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
      const mark = (id: string) => call("set_source_attention", { level: "focus", reason: "本人的工作依据", ids: [id] });
      const early = cands.length ? await mark(cands[0].id) : null;
      const results: Record<string, unknown>[] = [];
      for (const c of cands) results.push(await judge(c));
      for (const r of results) {
        const after = await mark(String(r.id));
        r.after = after.isError ? text(after) : "ok";
      }
      await say(JSON.stringify({ early: early ? (early.isError ? text(early) : "ok") : null, results }));
      return { stopReason: "end_turn" as const };
    }
    const at = prompt.indexOf("判断这些材料的空间归属");
    const start = prompt.indexOf("[", at);
    const end = prompt.indexOf("\n", start);
    const cands = JSON.parse(prompt.slice(start, end < 0 ? undefined : end)) as Cand[];
    const results: Record<string, unknown>[] = [];
    for (const c of cands) results.push(await judge(c));
    await say(JSON.stringify(results));
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// A dreamer reads another profile's folder and attaches a draft through the real MCP bridge.
export async function dream({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-dream", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
      if (r.isError) throw new Error(JSON.stringify(r.content));
      return (r.content as { text?: string }[]).map((b) => b.text ?? "").join("\n");
    };
    const folder = /经验太多的目录：\n- 档案\/角色 (\S+) · 目录 (.+) · \d+ 条经验/.exec(prompt);
    if (!folder) throw new Error("没有收到经验目录");
    const memories = await call("recall", { agent: folder[1], folder: folder[2] });
    const id = /^- (m_[\w-]+)/m.exec(memories)?.[1];
    if (!id) throw new Error("没有读到档案经验");
    await call("save_skill", { name: "folder-troubleshooting", description: "排查项目 A 的重复故障", body: `先核对现象，再按经验查原因。\n\n| 现象 | 原因 | 处理 |\n| --- | --- | --- |\n| 超时 | 连接耗尽 | 检查连接池，见 mem:${id} |`, agent: folder[1] });
    await say("已读完目录并保存技能，经验保持原样。");
  } finally {
    await client.close();
    // This stand-in serves one turn; exit even where Windows taskkill is unavailable.
    setTimeout(() => process.exit(0), 500).unref();
  }
  return { stopReason: "end_turn" as const };
}
