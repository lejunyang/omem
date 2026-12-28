import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { Scenario } from "./scenario.ts";

// FAKE_MODE=tasks: a delegation driven by tasks (code-loop.ts). The coder splits the work, commits
// each task with its Omem-Task line and says it is done; review-lead plans the review and rules
// (the business finding is fixed without the owner, the naming nit goes to the owner); the
// business check finds that its fix broke something the first time (so it is reverted and redone).
export async function runTasks({ p, prompt, say, sessions, cwds }: Scenario): Promise<PromptResponse> {
  // The round's task asking for a split (the coder role says something alike, so match the task's words).
  const PLAN_ASK = "做法见角色说明里的“修改项”）。先用 `plan_tasks` 拆分";
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-tasks", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  let direct: Set<string> | null = null;
  const call = async (name: string, args: Record<string, unknown>) => {
    direct ??= new Set((await client.listTools()).tools.map((t) => t.name));
    const r = await client.callTool(direct.has(name) || !direct.has("omem_call") ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ name, args, error: r.isError ? r.content : null }) + "\n");
    return r;
  };
  try {
    if (prompt.includes("只输出一个 JSON")) { await say("{}"); return { stopReason: "end_turn" as const }; }
    if (prompt.includes("的编码环境，调用 submit_environment") && process.env.FAKE_ENVIRONMENT) {
      const cwd = cwds.get(p.sessionId)!;
      const guide = readFileSync(join(cwd, "AGENTS.md"), "utf8");
      if (!guide.includes("workkit install")) throw new Error("missing project instructions");
      const report = JSON.parse(process.env.FAKE_ENVIRONMENT);
      const result = await call("submit_environment", report);
      if (result.isError) throw new Error(JSON.stringify(result.content));
      await say("已确认项目安装方式。");
      return { stopReason: "end_turn" };
    }
    if (process.env.FAKE_REQUEST_INSTALL && prompt.includes("独立")) {
      const cwd = cwds.get(p.sessionId)!;
      const mark = join(cwd, ".interrupted");
      if (!existsSync(mark)) {
        writeFileSync(mark, "first");
        const result = await call("request_install", JSON.parse(process.env.FAKE_REQUEST_INSTALL));
        if (result.isError) throw new Error(JSON.stringify(result.content));
        await say("已申请工具，等待恢复。");
      } else {
        const output = execFileSync("go", ["version"], { cwd, encoding: "utf8" }).trim();
        appendFileSync(mark, output);
        await say("恢复后已核对环境。");
      }
      return { stopReason: "end_turn" };
    }
    // FAKE_DESIGN_NEEDED: the designer before coding (designs/work.ts). A first version with a question
    // for the owner; asked again with what the owner said, the next version under the same id.
    if (prompt.includes("# 写方案")) {
      const again = prompt.includes("## 上一版");
      const r = await call("submit_design", {
        facts: [{ text: "退款金额在退款单和对账两处各算一遍", refs: ["refund.ts:1"] }],
        decisions: [{
          ...(again ? { id: "D1" } : {}),
          kind: "change", title: again ? "退款金额只在 refund.ts 里算，对账直接调用" : "退款金额在 refund.ts 里算", reqs: ["退款只按未发货的行计算"],
          fields: { behavior: { brief: "全退 → 只退未发货的行", table: { head: ["情况", "现在", "改后"], rows: [["部分发货", "全退", "只退未发货的行"]] } }, where: { brief: "refund.ts 一处" }, callers: { brief: "对账脚本" }, migration: { brief: "不涉及：只改计算" } },
          question: { text: "运费怎么退", options: ["按金额比例", "按件数比例"], recommended: 0 },
        }],
        ...(again ? { note: "按意见改了对账" } : {}),
      });
      await say(`写好了 ${r.isError ? JSON.stringify(r.content) : "ok"}${again ? "（第二版）" : ""}`);
      return { stopReason: "end_turn" as const };
    }
    // The check before coding (business-analyst): the history of the file, then the brief.
    if (prompt.includes("# 编码前检查")) {
      const history = await call("code_history", { space: "shop-api", paths: ["refund.ts"] });
      const said = ((history.content as { text: string }[])[0]?.text ?? "").includes("最近的提交") ? "提交记录里只有初始化" : "没有记录";
      await call("submit_brief", {
        ...(process.env.FAKE_DESIGN_NEEDED ? { design: { needed: true, why: "要改退款金额在退款单和对账之间的分工" } } : {}),
        summary: `改退款计算会影响退款单列表和对账（${said}）`,
        reuse: [{ what: "退款金额计算", where: "refund.ts:1", how: "调用 computeRefund", gap: "补上未发货行的过滤" }],
        impacts: [{ text: "对账脚本按退款金额汇总，金额口径变了要一起改", where: ["refund.ts"] }],
        history: [{ text: "以前把未发货的行也算进了退款", refs: ["run:r-old"] }],
        regressions: [{ text: "退款金额的单元测试", how: "node --test refund.test.ts", auto: true }, { text: "退款单列表展示的金额", how: "打开退款单列表看金额", auto: false }],
      });
      await say("查完了");
      return { stopReason: "end_turn" as const };
    }
    // Conflicts the host hands over (a helper's commits picked onto the work branch): keep both sides.
    if (prompt.includes("# 解决 Git 冲突")) {
      const cwd = cwds.get(p.sessionId)!;
      const files = [...prompt.matchAll(/^- (\S+)$/gm)].map((m) => m[1]).filter((f) => existsSync(join(cwd, f)));
      for (const f of files) {
        writeFileSync(join(cwd, f), readFileSync(join(cwd, f), "utf8").replace(/^(<{7}|={7}|>{7}).*\r?\n/gm, ""));
      }
      await say(`合并了两边：${files.join("、")}`);
      return { stopReason: "end_turn" as const };
    }
    // The coder asks the check that raised its task: the check answers from its own session.
    if (prompt.includes("在工作中向你请教") && prompt.includes("## 它的问题")) {
      await say("要去掉的是 shipped 为 true 的行，未发货的行照常退。");
      return { stopReason: "end_turn" as const };
    }
    // review-lead rules on a dispute: the reviewer is right about T1, the coder about the rest.
    if (prompt.includes("# 裁决异议")) {
      for (const m of prompt.matchAll(/^### T(\d+) /gm)) await call("rule_dispute", { task: `T${m[1]}`, decision: m[1] === "1" ? "reviewer" : "coder", note: m[1] === "1" ? "需求第 3 条写明已发货的行不退，评审说得对" : "这条路径走不到，异议成立" });
      await say("裁决完成");
      return { stopReason: "end_turn" as const };
    }
    if (prompt.includes("# 决定这次评审看什么")) {
      const second = process.env.FAKE_OVERLAP && !prompt.includes("上次评审以后") ? { second_look: [{ name: "review-business", focus: "支付渠道" }] } : {};
      await call("plan_review", { checks: [{ name: "reviewer", focus: "退款金额的边界" }, { name: "review-business", focus: "已发货的行" }], skipped: [{ name: "review-style", reason: "没有新增文件" }], ...second, summary: "改的是退款计算，功能和业务各看一遍" });
      await say("计划好了");
      return { stopReason: "end_turn" as const };
    }
    if (prompt.includes("你这次只做需求拆分")) {
      await call("submit_change_points", { change_points: [{ id: "C1", title: "只退未发货的行", status: "done", locations: [{ file: "refund.ts" }] }] });
      await say("拆分完成");
      return { stopReason: "end_turn" as const };
    }
    // review-lead on what a second look found: everything it raised is new, accepted.
    if (prompt.includes("# 裁决复看的问题")) {
      const section = prompt.slice(prompt.indexOf("## 复看提的问题"));
      const ids = [...section.slice(0, section.indexOf("## 这次交办按修改项推进")).matchAll(/^- #(\d+) \[/gm)].map((m) => Number(m[1]));
      await call("rule_review", { rulings: ids.map((id) => ({ id, decision: "accept" })), verdict: ids.length ? "revise" : "approve", summary: "复看的问题都要改" });
      await say("裁决完成");
      return { stopReason: "end_turn" as const };
    }
    const leadRound = /你在裁决第 (\d+) 轮/.exec(prompt)?.[1];
    if (leadRound) {
      const ids = [...prompt.matchAll(/- #(\d+) \[([^\]]+)\] (?:\S+ )?([^\n]+)/g)].map((m) => ({ id: Number(m[1]), tag: m[2], title: m[3] }));
      const rulings = ids.map((x) => x.title.includes("命名") ? { id: x.id, decision: "accept", owner: { question: "退款函数要不要统一改名成 refundable？", options: ["改名", "保持现状"] } } : { id: x.id, decision: "accept" });
      await call("rule_review", { rulings, verdict: rulings.length ? "revise" : "approve", summary: rulings.length ? "业务问题直接改，命名问本人" : "没有要改的" });
      await say("裁决完成");
      return { stopReason: "end_turn" as const };
    }
    if (prompt.includes("# 验证修改项")) {
      const tasks = [...prompt.matchAll(/^### T(\d+) (.+)$/gm)].map((m) => ({ seq: Number(m[1]), title: m[2] }));
      const results = tasks.map((t) => !t.title.includes("已发货行不能退") ? { task: `T${t.seq}`, verdict: "fixed" }
        : process.env.FAKE_OVERLAP ? (prompt.includes("没改好") ? { task: `T${t.seq}`, verdict: "fixed" } : { task: `T${t.seq}`, verdict: "not_fixed", note: "部分发货的订单还没处理" })
        : !prompt.includes("改出了新问题") ? { task: `T${t.seq}`, verdict: "regressed", note: "过滤写反了，未发货的行也被去掉了" } : { task: `T${t.seq}`, verdict: "fixed" });
      await call("verify_tasks", { results });
      await say("验证完成");
      return { stopReason: "end_turn" as const };
    }
    if (prompt.includes("## 这次是复看")) {
      if (process.env.FAKE_LOOK_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_LOOK_DELAY)));
      const findings = prompt.includes("上次评审以后") ? [] : [{ severity: "major", file: "refund.ts", line: 1, title: "退款要按支付渠道分开算", suggestion: "按支付渠道分组后再算" }];
      const res = await call("submit_review", { verdict: findings.length ? "changes_requested" : "approved", summary: "复看", findings });
      await say(`结论：${findings.length ? "需要修改" : "通过"}${res.isError ? JSON.stringify(res.content) : ""}`);
      return { stopReason: "end_turn" as const };
    }
    const checks = checksAsked(prompt);
    if (checks.length) {
      const later = prompt.includes("上次评审以后");
      for (const { label, name } of checks) {
        const findings = later ? [] : label === "业务" ? [{ severity: "major", file: "refund.ts", line: 1, title: "已发货行不能退", suggestion: "过滤已发货行" }] : [{ severity: "nit", title: "命名可以更具体" }];
        await call("submit_review", { verdict: findings.length ? "changes_requested" : "approved", summary: `${label}评审`, findings, ...(name ? { check: name } : {}) });
      }
      await say(`结论：${later ? "通过" : "需要修改"}`);
      return { stopReason: "end_turn" as const };
    }
    // The coder: split first if asked, then each task in its own commit.
    const cwd = cwds.get(p.sessionId)!;
    const commit = (seq: number, line: string) => {
      appendFileSync(join(cwd, "refund.ts"), `${line}\n`);
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", `T${seq} 的改动\n\nOmem-Task: T${seq}`], { cwd });
    };
    let seqs: number[] = [];
    // FAKE_PARALLEL: three tasks, two handed to helpers, the first done here.
    if (process.env.FAKE_PARALLEL && prompt.includes(PLAN_ASK)) {
      const made = await call("plan_tasks", { tasks: [{ title: "退款只算未发货的行" }, { title: "运费按比例退" }, { title: "补退款说明" }], rounds: 3 });
      const planned = [...String((made.content as { text: string }[])[0].text).matchAll(/T(\d+) /g)].map((m) => Number(m[1]));
      const sent = await call("dispatch_tasks", { groups: [{ tasks: [`T${planned[1]}`], note: "只改运费" }, { tasks: [`T${planned[2]}`] }] });
      if (sent.isError) await say(`分派失败 ${JSON.stringify(sent.content)}`);
      seqs = [planned[0]];
    } else if (prompt.includes(PLAN_ASK)) {
      const byDesign = prompt.includes("## 方案（");
      if (byDesign) await call("plan_tasks", { tasks: [{ title: "不存在的决定", decision: "D9" }] });
      const made = await call("plan_tasks", { tasks: [{ title: "退款只算未发货的行", done_when: "已发货的行不计入退款", ...(byDesign ? { decision: "D1" } : {}) }, { title: "补退款测试", done_when: "有覆盖已发货行的测试" }], rounds: 6 });
      seqs = [...String((made.content as { text: string }[])[0].text).matchAll(/T(\d+) /g)].map((m) => Number(m[1]));
    } else if (prompt.includes("还没做完（没有 finish_task）")) {
      // Resume unfinished tasks. Ignore the hour (e.g. T03) in the prompt's ISO timestamp.
      seqs = [...prompt.split("还没做完")[0].matchAll(/\bT(\d+)\b/g)].map((m) => Number(m[1]));
    } else if (process.env.FAKE_HELPER_ASKS && prompt.includes("# 你是编码助手")) {
      // FAKE_HELPER_ASKS: a helper that plans and asks whether to go ahead, then ends its turn.
      await say("规划已完成：先改运费，再补说明。是否按这个规划执行？");
      return { stopReason: "end_turn" as const };
    } else seqs = [...prompt.matchAll(/^### T(\d+) /gm)].map((m) => Number(m[1]));
    // FAKE_ONE_PER_TURN: like a coder that does one task and ends its turn.
    if (process.env.FAKE_ONE_PER_TURN) seqs = seqs.slice(0, 1);
    for (const seq of [...new Set(seqs)]) {
      // Unsure about the business finding the first time: ask the check that raised it.
      if (prompt.includes(`### T${seq} 已发货行不能退`) && !prompt.includes("问业务")) await call("ask_reviewer", { task: `T${seq}`, question: "过滤的是已发货还是未发货的行？" });
      // The test task is left uncommitted, as a sandbox that cannot write Git would: finish_task commits it.
      if (seq === 2 && prompt.includes(PLAN_ASK)) appendFileSync(join(cwd, "refund.test.ts"), "// 已发货的行不退\n");
      else commit(seq, `export const t${seq} = ${Date.now() % 1000};`);
      if (process.env.FAKE_SHOTS && process.env.OMEM_ARTIFACTS && prompt.includes(PLAN_ASK)) {
        mkdirSync(join(process.env.OMEM_ARTIFACTS, "改后"), { recursive: true });
        writeFileSync(join(process.env.OMEM_ARTIFACTS, "改后", `T${seq}-退款单.png`), Buffer.from("89504e470d0a1a0a", "hex"));
        // …and one for the other task, under its own folder, before it gets to it.
        if (seq === seqs[0] && seqs[1]) {
          mkdirSync(join(process.env.OMEM_ARTIFACTS, `T${seqs[1]}`), { recursive: true });
          writeFileSync(join(process.env.OMEM_ARTIFACTS, `T${seqs[1]}`, "测试报告.txt"), "2 passed");
        }
      }
      // FAKE_UI_LINT: the first task also styles the refund page with a spacing off the scale; held up at
      // finish_task (loops/uidesign/finish-lint.ts), it takes the value the check suggests and finishes again.
      if (process.env.FAKE_UI_LINT && seq === seqs[0] && prompt.includes(PLAN_ASK)) {
        const css = (margin: number) => {
          writeFileSync(join(cwd, "refund.css"), `.refund {\n  margin: ${margin}px;\n}\n`);
          execFileSync("git", ["add", "refund.css"], { cwd });
          execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", `T${seq} 的样式\n\nOmem-Task: T${seq}`], { cwd });
        };
        css(7);
        const held = await call("finish_task", { task: `T${seq}`, summary: `做完了 T${seq}，跑了测试` });
        const said = (held.content as { text: string }[]).map((c) => c.text).join("\n");
        await say(`界面检查：${held.isError ? "被挡" : "通过"}｜${said}`);
        if (held.isError && said.includes("界面规范检查没过")) css(Number(/margin: 7px → .*?(\d+)px/.exec(said)?.[1] ?? 8));
        else continue;
      }
      await call("finish_task", { task: `T${seq}`, summary: `做完了 T${seq}，跑了测试`, ...(seq === 1 && prompt.includes("## 方案（") ? { deviation: "对账脚本也顺手改成调用 refund.ts", simpler: "导出任务也可以改成同一个函数，这次没做" } : {}) });
    }
    // FAKE_OVERLAP: still at work while its checks verify and a second look runs; what comes back
    // in a tool result (not fixed, new from the second look) is done in this same turn.
    if (process.env.FAKE_OVERLAP && seqs.length && !prompt.includes(PLAN_ASK) && !prompt.includes("## 还在你这一轮的项")) {
      for (let i = 0; i < 150; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const text = ((await call("search", { query: "退款" })).content as { text: string }[]).map((c) => c.text).join("\n");
        const back = [...text.matchAll(/^- T(\d+)「[^\n]*\n\s+在这一轮接着改/gm)].map((m) => Number(m[1]));
        const added = /复看（另一个模型）新发现：([^\n]*)，已经加给你这一轮/.exec(text);
        const fresh = added ? [...added[1].matchAll(/T(\d+)「/g)].map((m) => Number(m[1])) : [];
        for (const seq of [...back, ...fresh]) {
          commit(seq, `export const t${seq}b = ${i};`);
          await call("finish_task", { task: `T${seq}`, summary: `按反馈改了 T${seq}` });
          seqs.push(seq);
        }
        if (added) break;
      }
    }
    // FAKE_DERIVED: without a design, what it changed as a change description at the end.
    if (process.env.FAKE_DERIVED && prompt.includes(PLAN_ASK)) {
      const r = await call("submit_design", { decisions: [{ kind: "change", title: "退款只算未发货的行", fields: { behavior: { brief: "全退 → 只退未发货的行" } }, tasks: [...new Set(seqs)].slice(0, 1) }] });
      await say(`变更说明 ${r.isError ? JSON.stringify(r.content) : "ok"}`);
    }
    await say(`做完了 ${seqs.map((n) => `T${n}`).join("、")}`);
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

/** The checks a review session was given: one (“你负责的评审项：业务”, handed in without a name), or several with their names. */
export function checksAsked(prompt: string): { label: string; name?: string }[] {
  const one = /你负责的评审项：(\S+)/.exec(prompt)?.[1];
  if (one) return [{ label: one }];
  const several = /这次你负责 \d+ 个评审项：(.+)/.exec(prompt)?.[1];
  return several ? [...several.matchAll(/([^、（]+)（([\w-]+)）/g)].map((m) => ({ label: m[1], name: m[2] })) : [];
}

/**
 * review-lead deciding what a review of a delegation that goes by rounds looks at (code-loop.ts
 * leadReviewPlan), in every mode but tasks: FAKE_PLAN names the checks it picks (comma separated);
 * without it no plan is submitted and the host's fallback (the functional check and the owner's) runs.
 * FAKE_PLAN_LOG gets each planning prompt.
 */
export async function planReviewTurn({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  if (process.env.FAKE_PLAN_LOG) appendFileSync(process.env.FAKE_PLAN_LOG, JSON.stringify({ prompt }) + "\n");
  const picks = (process.env.FAKE_PLAN ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!picks.length) {
    await say("没有提交计划");
    return { stopReason: "end_turn" as const };
  }
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-plan", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const args = { checks: picks.map((name) => ({ name, focus: "退款金额" })), summary: `请 ${picks.join("、")} 看` };
    const r = await client.callTool(direct.has("plan_review") ? { name: "plan_review", arguments: args } : { name: "omem_call", arguments: { tool: "plan_review", args } });
    await say(r.isError ? `计划没交上：${JSON.stringify(r.content)}` : "计划好了");
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

export async function syncRound({ p, prompt, say, sessions, cwds }: Scenario): Promise<PromptResponse> {
  const cwd = cwds.get(p.sessionId)!;
  const gate = process.env.FAKE_SYNC_GATE!;
  if (prompt.includes("只输出一个 JSON") || prompt.includes("你在裁决第")) {
    await say("{}");
    return { stopReason: "end_turn" as const };
  }
  const checks = checksAsked(prompt);
  const split = prompt.includes("你这次只做需求拆分");
  const initialSync = prompt.includes("核对轮前同步");
  if (!checks.length && !split && !initialSync) {
    writeFileSync(gate + ".ready", "ready");
    while (!existsSync(gate)) await new Promise(done => setTimeout(done, 20));
  }
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-sync", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
  try {
    if (checks.length || split) {
      if (readFileSync(join(cwd, "integration.txt"), "utf8").trim() !== "confirmed") throw new Error("没有读到本轮同步的文件");
      if (split) {
        const point = { id: "C1", title: "合入分支上的文件", status: "done", locations: [{ file: "integration.txt", start: 1, end: 1 }] };
        const result = await client.callTool({ name: "submit_change_points", arguments: { change_points: [point] } });
        if (result.isError) throw new Error(JSON.stringify(result.content));
        await say("已将同步带入的文件列为变更点。");
      } else {
        for (const { name } of checks) {
          const result = await client.callTool({ name: "submit_review", arguments: { ...(name && { check: name }), verdict: "approved", summary: "已核对 integration.txt 的内容", findings: [] } });
          if (result.isError) throw new Error(JSON.stringify(result.content));
        }
        await say("结论：通过");
      }
      return { stopReason: "end_turn" as const };
    }
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    const steering = initialSync ? null : await client.callTool({ name: "list_pages", arguments: {} });
    const text = initialSync ? prompt : (steering!.content as { text?: string }[]).map(item => item.text ?? "").join("\n");
    const request = /"request_id":"([^"]+)"/.exec(text)?.[1];
    if (!request || !tools.includes("sync_branch")) throw new Error("未收到待同步请求或没有工具");
    const result = await client.callTool({ name: "sync_branch", arguments: { request_id: request } });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    if (initialSync) await say(`编码前已读取：${readFileSync(join(cwd, "integration.txt"), "utf8").trim()}`);
    await say(JSON.stringify(result.content));
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}

// FAKE_MODE=review: the coder edits a file in its worktree; a review check reports with
// submit_review — the "业务" check asks for a change, the others approve.
export async function reviewCode({ p, prompt, say, sessions, cwds }: Scenario): Promise<PromptResponse> {
  const checks = checksAsked(prompt);
  // Host one-shot judgements (tier estimate, triage): keep the conditions' choice.
  if (prompt.includes("只输出一个 JSON")) {
    await say("{}");
    return { stopReason: "end_turn" as const };
  }
  // review-lead: accept the business finding, reject the rest, ask for one more round of business only.
  const leadRound = /你在裁决第 (\d+) 轮/.exec(prompt)?.[1];
  // FAKE_NO_RULING: review-lead ends without ruling, so the host merges the checks' findings itself.
  if (leadRound && process.env.FAKE_NO_RULING) {
    await say("没有裁决");
    return { stopReason: "end_turn" as const };
  }
  if (leadRound) {
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "fake-lead", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      const ids = [...prompt.matchAll(/- #(\d+) \[([^\]]+)\]/g)].map((m) => ({ id: Number(m[1]), tag: m[2] }));
      const rulings = ids.map((x) => (x.tag.startsWith("业务") && x.tag.includes("严重") ? { id: x.id, decision: "accept" } : { id: x.id, decision: "reject", note: "不影响这次需求" }));
      // Against a design: what came of each decision, and the assessment's concern now.
      const byDesign = prompt.includes("## 方案：") ? { decisions: [{ id: "D1", done: "partly", deviation: "金额在网关里又算了一遍", concerns: [{ id: "C1", state: "resolved", note: "分支改了对账" }] }] } : {};
      const res = await client.callTool({ name: "rule_review", arguments: { rulings, verdict: rulings.some((r) => r.decision === "accept") ? "revise" : "approve", summary: `第 ${leadRound} 轮：业务问题要改`, change_request: "1. refund.ts:1 已发货行不能退：过滤已发货行", rerun: ["review-business"], ...byDesign } });
      await say(`负责人结论
${JSON.stringify({ tools, error: res.isError ? res.content : null })}`);
    } finally { await client.close(); }
    return { stopReason: "end_turn" as const };
  }
  // The split of a branch review against a design: files under decisions, one file not in the diff refused first.
  if (prompt.includes("把改动归到方案的决定上")) {
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "fake-design-split", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
    try {
      const direct = new Set((await client.listTools()).tools.map((t) => t.name));
      const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
      const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
      const bad = await call("submit_change_points", { decisions: [{ decision: "D1", files: ["nope.ts"] }] });
      const ok = await call("submit_change_points", { decisions: [{ decision: "D1", files: ["refund.ts", "lines.ts"] }] });
      await say(`归属 ${JSON.stringify({ bad: bad.isError ? text(bad) : "accepted", ok: ok.isError ? text(ok) : text(ok) })}`);
    } finally { await client.close(); }
    return { stopReason: "end_turn" as const };
  }
  // The requirement split: one change point, with one made-up source id corrected after the tool refuses it.
  if (prompt.includes("你这次只做需求拆分")) {
    const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
    const client = new Client({ name: "fake-split", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
    try {
      const point = { id: "C1", title: "只退未发货的行", status: "done", locations: [{ file: "refund.ts", start: 1, end: 3 }] };
      // Reworking an earlier split by the owner's note: the point goes under a page; a parent that is not there is refused.
      if (prompt.includes("## 之前的拆分")) {
        const badTree = await client.callTool({ name: "submit_change_points", arguments: { change_points: [{ ...point, parent: "M9" }] } });
        await client.callTool({ name: "submit_change_points", arguments: { change_points: [{ id: "M1", title: "退款申请页", status: "done" }, { ...point, parent: "M1" }] } });
        await say(`重新整理 ${JSON.stringify(badTree.isError ?? false)} ${prompt.includes("## 本人这次的要求\n\n按页面分组")}`);
        return { stopReason: "end_turn" as const };
      }
      const bad = await client.callTool({ name: "submit_change_points", arguments: { change_points: [{ ...point, refs: ["src:s0nothere00000000"] }] } });
      await client.callTool({ name: "submit_change_points", arguments: { change_points: [point] } });
      await say(`拆分完成 ${JSON.stringify(bad.isError ?? false)}`);
    } finally { await client.close(); }
    return { stopReason: "end_turn" as const };
  }
  // Git conflicts the host hands over: keep both sides for the host to stage (FAKE_CONFLICT=giveup leaves them).
  if (prompt.includes("# 解决 Git 冲突")) {
    const cwd = cwds.get(p.sessionId)!;
    const files = [...prompt.matchAll(/^- (\S+)$/gm)].map((m) => m[1]).filter((f) => existsSync(join(cwd, f)));
    const required = process.env.FAKE_CONFLICT_NOTE;
    const canResolve = required ? prompt.includes(required) : process.env.FAKE_CONFLICT !== "giveup";
    if (canResolve) for (const f of files) {
      writeFileSync(join(cwd, f), readFileSync(join(cwd, f), "utf8").replace(/^(<{7}|={7}|>{7}).*\r?\n/gm, ""));
    }
    await say(canResolve ? `合并了两边：${files.join("、")}` : "解决不了");
    return { stopReason: "end_turn" as const };
  }
  if (!checks.length) {
    // FAKE_CODER_LOG: what the coder was sent, one JSON line per turn.
    if (process.env.FAKE_CODER_LOG) appendFileSync(process.env.FAKE_CODER_LOG, JSON.stringify({ session: p.sessionId, prompt }) + "\n");
    appendFileSync(join(cwds.get(p.sessionId)!, "refund.ts"), `export const round = ${prompt.includes("上一轮评审要求修改") ? 2 : 1};
`);
    await say("已实现退款金额计算。");
    return { stopReason: "end_turn" as const };
  }
  const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
  const client = new Client({ name: "fake-review", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    // On another device's AI the code is read through omem: what each read and one attempt to write gave.
    const read = async (args: Record<string, unknown>) => { const r = await client.callTool({ name: "code_workspace", arguments: args }); return ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join(""); };
    const away = tools.includes("code_workspace") ? { away: { file: await read({ action: "read", path: "refund.ts" }), diff: await read({ action: "git", git: "diff", path: "refund.ts" }), write: await read({ action: "write", path: "refund.ts", content: "x" }) } } : {};
    // FAKE_LEAVE_OUT: a session with several checks ends without handing this one in.
    const handIn = checks.length > 1 ? checks.filter((c) => c.name !== process.env.FAKE_LEAVE_OUT) : checks;
    const refused = checks.length > 1 ? await client.callTool({ name: "submit_review", arguments: { verdict: "approved", summary: "没写是哪一项", findings: [] } }) : null;
    for (const { label: check, name } of handIn) {
      const asks = check === "业务";
      // The business check also maps the requirement to the code; a review of an item says it read the materials.
      const changePoints = asks ? [{ id: "C1", title: "只退未发货的行", status: "partial", requirement: "退款只按未发货的行计算", locations: [{ file: "refund.ts", start: 1, end: 3 }] }] : undefined;
      const decision = prompt.includes("## 方案：") ? { decision: "D1" } : {};
      // A re-review (agents/rereview.ts): the business check rules on the earlier findings it raised — the
      // shipped-lines one fixed, the naming one still there — raises one new finding, and leaves the rest alone.
      const rereview = prompt.includes("## 这是复审");
      const prior = rereview && asks ? [...prompt.matchAll(/^- #(\d+) \[\w+\] (.+?) ——/gm)].filter((m) => m[2] !== "可以补一条测试").map((m) => ({ id: Number(m[1]), status: m[2] === "已发货行不能退" ? "fixed" : "still", note: m[2] === "已发货行不能退" ? "新提交里过滤了已发货的行" : "名字还是 refundAmount" })) : undefined;
      const findings = rereview ? (asks ? [{ severity: "minor", file: "refund.ts", line: 2, title: "复审时发现的新问题" }] : []) : asks ? [{ severity: "major", file: "refund.ts", line: 1, title: "已发货行不能退", suggestion: "过滤已发货行", ...decision }, { severity: "nit", title: "命名可以更具体" }] : [{ severity: "minor", title: "可以补一条测试" }];
      await client.callTool({ name: "submit_review", arguments: { verdict: asks ? "changes_requested" : "approved", summary: `${check}评审${prompt.includes("## 所属事项") ? "（读了事项材料）" : ""}${rereview && prompt.includes("增量 diff") ? "（看了增量）" : ""}`, findings, change_points: changePoints, ...(name ? { check: name } : {}), ...(prior ? { prior } : {}) } });
    }
    const asked = checks.some((c) => c.label === "业务");
    await say(`结论：${asked ? "需要修改" : "通过"}
${JSON.stringify({ check: checks.map((c) => c.label).join("、"), tools, ...(refused ? { refused: refused.isError ?? false } : {}), ...away })}`);
  } finally { await client.close(); }
  return { stopReason: "end_turn" as const };
}
