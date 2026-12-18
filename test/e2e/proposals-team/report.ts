/**
 * The receipt of 场景 B (docs/v2/restructure/proposals.md §3.4): each step's outcome and what it asserted,
 * and every check counted by where it went through — 网页 (a page in the browser), HTTP (the server's API
 * with a person's own token), 真实调度 (omem's run queue, dispatch and tools), 测试模型 (the fixed answers
 * of agent.ts, not a real model) and 数据目录 (the demo's database and files, read only, for what no API
 * shows: who a question went to, what reached the disk). Written to `$OMEM_ARTIFACTS/P16/` or the system
 * temp directory, never into the repository; tokens and logins are not written.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Channel = "web" | "http" | "sched" | "model" | "data";
export type Outcome = "pass" | "fail" | "skip";
export const CHANNELS: Record<Channel, string> = { web: "网页", http: "HTTP", sched: "真实调度", model: "测试模型", data: "数据目录（只读核对）" };
const OUTCOME: Record<Outcome, string> = { pass: "通过", fail: "失败", skip: "跳过" };
/** Assertion messages carry the terminal's colours. */
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

type Check = { step: number; channel: Channel; label: string; outcome: Outcome; note?: string };
type Step = { n: number; title: string; outcome: Outcome | "running"; reason?: string };

/** `$OMEM_ARTIFACTS/P16`, else the system temp directory (vitest's per-run temp root is removed after the run). */
export function artifactsDir(): string {
  const temp = tmpdir();
  const system = basename(temp).startsWith("omem-tests-") ? dirname(temp) : temp;
  const dir = process.env.OMEM_ARTIFACTS ? join(process.env.OMEM_ARTIFACTS, "P16") : join(system, "omem-artifacts", "P16");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export class Report {
  readonly dir: string;
  readonly checks: Check[] = [];
  readonly steps = new Map<number, Step>();
  readonly notes: string[] = [];
  readonly env: Record<string, string> = {};
  unexecuted: string | null = null;
  constructor(dir: string) { this.dir = dir; }

  begin(n: number, title: string) { this.steps.set(n, { n, title, outcome: "running" }); }
  end(n: number, outcome: Outcome, reason?: string) {
    const s = this.steps.get(n)!;
    s.outcome = outcome;
    if (reason) s.reason = plain(reason);
  }
  /** One assertion, counted under its channel; a failure is recorded and thrown on. */
  async check(step: number, channel: Channel, label: string, fn: () => unknown | Promise<unknown>) {
    try {
      await fn();
      this.checks.push({ step, channel, label, outcome: "pass" });
    } catch (e) {
      this.checks.push({ step, channel, label, outcome: "fail", note: plain(String((e as Error).message ?? e)).slice(0, 600) });
      throw e;
    }
  }
  skip(step: number, channel: Channel, label: string, note: string) { this.checks.push({ step, channel, label, outcome: "skip", note }); }
  note(text: string) { this.notes.push(text); }

  counts() {
    const by = Object.fromEntries(Object.keys(CHANNELS).map((c) => [c, { pass: 0, fail: 0, skip: 0 }])) as Record<Channel, Record<Outcome, number>>;
    for (const c of this.checks) by[c.channel][c.outcome]++;
    return by;
  }

  write(): { json: string; md: string } {
    const counts = this.counts();
    const steps = [...this.steps.values()].sort((a, b) => a.n - b.n);
    const executed = steps.filter((s) => s.outcome === "pass" || s.outcome === "fail").length;
    const json = join(this.dir, "report.json"), md = join(this.dir, "report.md");
    writeFileSync(json, JSON.stringify({ unexecuted: this.unexecuted, env: this.env, executed, steps, counts, checks: this.checks, notes: this.notes }, null, 2));
    const lines = ["# 场景 B 端到端回执（P16）", ""];
    if (this.unexecuted) lines.push(`**未执行：${this.unexecuted}**。执行 0 步，跳过 ${steps.length || 8} 步；场景 B 未验收，装好浏览器、构建之后重跑才算。`, "");
    for (const [k, v] of Object.entries(this.env)) lines.push(`- ${k}：${v}`);
    lines.push("", "| 步 | 内容 | 结果 | 说明 |", "| --- | --- | --- | --- |");
    for (const s of steps) lines.push(`| ${s.n} | ${s.title} | ${s.outcome === "running" ? "未结束" : OUTCOME[s.outcome]} | ${(s.reason ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
    lines.push("", "| 覆盖 | 通过 | 失败 | 跳过 |", "| --- | --- | --- | --- |");
    for (const [c, label] of Object.entries(CHANNELS)) lines.push(`| ${label} | ${counts[c as Channel].pass} | ${counts[c as Channel].fail} | ${counts[c as Channel].skip} |`);
    lines.push("", "## 逐项", "");
    for (const c of this.checks) lines.push(`- [${c.step}] ${CHANNELS[c.channel]} · ${OUTCOME[c.outcome]}：${c.label}${c.note ? `（${c.note.replace(/\n/g, " ")}）` : ""}`);
    if (this.notes.length) lines.push("", "## 说明", "", ...this.notes.map((n) => `- ${n}`));
    writeFileSync(md, lines.join("\n") + "\n");
    return { json, md };
  }
}
