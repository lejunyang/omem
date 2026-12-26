import { replayBlock } from "../../../kernel/agent/run/context-inputs.ts";
import type { ReplayArm } from "../../../kernel/agent/run/lessons.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { privateStudyUser, studyRunUser } from "../study-user.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import type { ReplayAxis } from "../../../core/config.ts";
import { one, run, dbLater } from "../../../core/db.ts";
import { now, truncate, localStamp } from "../../../core/util.ts";
import { NOT_FOUND } from "../../../context/memory/gaps.ts";
import { passiveBlock, passiveRecall, vectorsKeptToSpaces } from "../../../context/memory/passive.ts";
import { openingBlock, openingLeads } from "../../../context/search/opening/opening.ts";
import { aboutTask, aboutTurn } from "../../../kernel/agent/session/about.ts";
import { refsIn } from "../../../kernel/agent/session/leads.ts";
import { canonicalSourceId } from "../../../context/sources/links/duplicates.ts";
import { READ_ONLY_TOOLS } from "../../../kernel/agent/host/peer-agent.ts";
import { cached, filterHits, TIME_CUT_KINDS, visibleLines, visibleMemories, type RunView } from "../replay-view.ts";
import { lessonIdsForTask, runRole } from "../../../kernel/agent/run/runner.ts";
import { addRunEvent, createRun, flushRunText, setRunOutput, type RunContext } from "../../../kernel/agent/run/runs.ts";
import type { AgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import type { SkillCandidate } from "../replay-skills.ts";
import { replyOf, type AgentEvent } from "../../../kernel/agent/types.ts";
import { CONTEXT_TURNS, type Question, type AI } from "./questions.ts";

/** What a replay arm may use: the read-only tools minus those that read runs (the original answer, the owner's correction). */
export const REPLAY_TOOLS = [...[...READ_ONLY_TOOLS].filter((t) => t !== "list_runs" && t !== "read_run"), "list_skills", "read_skill"];
const PAGE_TOOLS = ["list_pages", "read_page"];
/** An arm that takes longer than this is stopped (each arm is otherwise an ordinary run, idle timeout included). */
const ARM_MINUTES = 30;

// ------------------------------------------------------------------ deterministic checks

export type Cite = { ref: string; ok: boolean; text?: string; problem?: string };
export type ArmCheck = { ok: boolean; problems: string[]; leaks: string[]; cites: Cite[]; notFound: boolean };

/**
 * Checks that need no model: every src:/mem:/msg: reference resolves, line numbers are in range,
 * nothing cited came after the question (that is a leak: the question is void), an empty or failed
 * answer fails. `other`: when this arm says it found nothing while the other cites lines that exist,
 * this one fails.
 */
export async function checkArm(app: App, asOf: string, answer: string, failed: string | null, hideMessages?: ReadonlySet<string>): Promise<ArmCheck> {
  const problems: string[] = [];
  const leaks: string[] = [];
  const cites: Cite[] = [];
  if (failed) problems.push(`运行失败：${truncate(failed, 160)}`);
  else if (!answer.trim()) problems.push("没有给出回答");
  const view: RunView = { asOf, cache: new Map(), hideMessages };
  for (const m of answer.matchAll(/src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g)) {
    const ref = m[0];
    if (cites.some((c) => c.ref === ref)) continue;
    const id = await canonicalSourceId(app, m[1]);
    const s = await one<{ id: string; kind: string; text: string; captured_at: string; deleted_at: string | null }>(app.db, "select id, kind, text, captured_at, deleted_at from sources where id = ?", id);
    if (!s || s.deleted_at) {
      cites.push({ ref, ok: false, problem: "找不到" });
      problems.push(`引用的材料不存在：${ref}`);
      continue;
    }
    const lines = s.text.split("\n");
    const from = m[2] ? Number(m[2]) : 1;
    const to = m[3] ? Number(m[3]) : m[2] ? from : Math.min(lines.length, 6);
    if (from < 1 || to < from || to > lines.length) {
      cites.push({ ref, ok: false, problem: `行号越界（共 ${lines.length} 行）` });
      problems.push(`行号越界：${ref}（共 ${lines.length} 行）`);
      continue;
    }
    if (s.captured_at > asOf) {
      leaks.push(`${ref} 在提问之后才收进来`);
      cites.push({ ref, ok: false, problem: "提问之后才有" });
      continue;
    }
    if (TIME_CUT_KINDS.has(s.kind)) {
      const vis = await visibleLines(app, view, s.id, s.text);
      const visible = lines.slice(from - 1, to).map((_, k) => vis[from - 1 + k]);
      if (hideMessages ? !visible.every(Boolean) : !visible.some(Boolean)) {
        const problem = hideMessages ? "包含提问之后的聊天或原问答的回答" : "引用的是提问之后的聊天";
        leaks.push(`${ref} ${problem}`);
        cites.push({ ref, ok: false, problem });
        continue;
      }
    }
    cites.push({ ref, ok: true, text: truncate(lines.slice(from - 1, Math.min(to, from + 5)).join("\n"), 400) });
  }
  for (const m of answer.matchAll(/mem:(m[0-9a-z]{8,})/g)) {
    const ref = m[0];
    if (cites.some((c) => c.ref === ref)) continue;
    const mem = await one<{ content: string; created_at: string }>(app.db, "select content, created_at from memories where id = ?", m[1]);
    if (!mem) {
      cites.push({ ref, ok: false, problem: "找不到" });
      problems.push(`引用的记忆不存在：${ref}`);
    } else if (mem.created_at > asOf) {
      leaks.push(`${ref} 是提问之后写的记忆`);
      cites.push({ ref, ok: false, problem: "提问之后写的" });
    } else cites.push({ ref, ok: true, text: truncate(mem.content.replace(/\n（撤回原因：[\s\S]*$/, ""), 300) });
  }
  for (const m of answer.matchAll(/msg:(msg[0-9a-z]{6,}|om_[\w-]+)/g)) {
    if (hideMessages?.has(m[1])) {
      leaks.push(`${m[0]} 是原问答的回答`);
      continue;
    }
    const msg = await one<{ created_at: string }>(app.db, "select created_at from messages where id = ?", m[1]);
    if (msg && msg.created_at >= asOf) leaks.push(`${m[0]} 是提问之后的消息`);
  }
  return { ok: !problems.length && !leaks.length, problems, leaks, cites, notFound: NOT_FOUND.test(answer.slice(0, 600)) };
}

/** “Not found” while the other arm cites lines that exist: this arm missed material that was there. */
export function crossCheck(a: ArmCheck, b: ArmCheck) {
  for (const [x, y] of [[a, b], [b, a]] as const)
    if (x.notFound && !x.problems.length && y.cites.some((c) => c.ok && c.ref.startsWith("src:"))) {
      x.problems.push(`说没找到，但另一份回答引用的原文存在（${y.cites.find((c) => c.ok && c.ref.startsWith("src:"))!.ref}）`);
      x.ok = false;
    }
}

// ------------------------------------------------------------------ arms

/** A child run of the replay, run right here (not through the queue, which the replay itself holds a slot of). */
export async function childRun(app: App, parent: string | { userId: string }, kind: "replay-arm" | "replay-judge" | "eval-arm" | "eval-judge" | "pair-scout", title: string, spaceId: string, input: Record<string, unknown>) {
  const parentId = typeof parent === "string" ? parent : undefined;
  const userId = typeof parent === "string" ? await studyRunUser(app, parent) : privateStudyUser(parent.userId);
  const r = await createRun(app, { kind, spaceId, title: truncate(title, 80), input, parentId, userId });
  await run(app.db, "update runs set status = 'running', started_at = ? where id = ? and status = 'queued'", now(), r.id);
  await app.emit({ type: "run", runId: r.id, status: "running" });
  return r.id;
}
export async function finishChild(app: App, id: string, error: string | null, output: Record<string, unknown>) {
  await flushRunText(app, id);
  await setRunOutput(app, id, output);
  await run(app.db, "update runs set status = ?, error = ?, finished_at = ?, quiet = 0 where id = ?", error ? "failed" : "done", error, now(), id);
  if (error) await addRunEvent(app, id, "error", { message: error });
  await app.emit({ type: "run", runId: id, status: error ? "failed" : "done" });
}

/** An arm's or judge's temporary working directory; on Windows the agent process may still hold it for a moment. */
export function removeLater(dir: string) {
  const rm = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  };
  if (!rm()) setTimeout(rm, 10_000).unref();
}

export const localTime = (app: App, at: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: app.config.timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(at));

const VARIANT_NOTE: Partial<Record<ReplayAxis, string>> = {
  R1: "这次回答前先把问题换成至少三种说法（同义词、简称、英文或代码里的名字），用 scan 穷举这些说法，再用 search 补充，读到原文后再作答。",
  R2: "这次不要只查当前空间：search、scan 用 space='*' 查所有可访问的空间，相关的材料在哪个空间就引用哪个。",
  W2: "这次先找相关的 Wiki 页面（search 的 scope=pages 或 list_pages）读一遍，再回材料核对后作答。",
  R3: "这次可以查本库之外的材料（你能用的外部工具），查到的写明出处。",
};

/** The task an arm gets: the question as it was asked, with the conversation before it. `extra`: what an evaluation's configuration adds (skills given with the task, a note). */
export async function armTask(app: App, q: Question, view: RunView, axis: ReplayAxis | null, spec: AgentSpec | null, skill?: SkillCandidate, extra?: string, injection?: ReplayArm["injection"]) {
  const userId = (await hostAccount(app)).userId, when = localTime(app, q.asOf);
  const note = extra ?? (axis === "K1" && skill ? `这次多给你一份做法（候选技能「${skill.name}」）。适用就照着做，不适用就忽略：\n\n${skill.text.slice(0, 6000)}` : axis ? VARIANT_NOTE[axis] : undefined);
  const head = `这是一次重答：下面的问题是在 ${when} 提的，把现在当作那个时间照常回答。这次只能读：写入、发消息、交办都用不了，也不需要；直接回答问题，引用照常写 src:/mem:。`;
  // What a run is given unasked (kernel/agent/session/recall.ts), looked up with the question and the talk before it
  // and as the library stood then: memories, without the ones the arm's own instructions will carry…
  const words = q.kind === "agent" ? aboutTask(q.question) : aboutTurn({ text: q.question, around: vectorsKeptToSpaces(app) ? undefined : q.context }), { about } = words;
  let passive = "", leads = "";
  try {
    const told = await lessonIdsForTask(app, { role: "assistant", spec: spec ?? undefined, spaceId: q.spaceId, userId, task: q.question, replay: { view, tools: REPLAY_TOOLS } });
    const hits = await passiveRecall(app, { text: q.kind === "agent" ? q.question : about, sourceSpaces: [q.spaceId], spaces: null, userId, spec: spec?.name ?? "assistant", home: q.spaceId, exclude: new Set(told), asOf: q.asOf });
    const ok = await visibleMemories(app, view, hits.map((h) => h.memory.id));
    passive = await passiveBlock(hits.filter((h) => ok.has(h.memory.id)), q.kind === "agent" ? "这次任务" : "这条消息");
  } catch {}
  // …and the materials and pages to start from.
  const { enabled, first } = app.config.search.opening;
  if (enabled && first && about) try {
    const found = await cached(view, ["opening", about, !!view.noPages, view.sourceLevels ?? null], () => openingLeads(app, {
      ...words, runId: null, continuing: false, spaceId: q.spaceId, readable: null, userId, materials: true, pages: !view.noPages,
      exclude: refsIn([q.question, q.context, q.dialogue].join("\n")), conversationId: null, limit: first,
    }, { at: q.asOf, hits: (hits) => filterHits(app, view, hits) }));
    if (found.length) leads = openingBlock(q.kind === "agent" ? "task" : "turn", found);
  } catch (e) { console.warn("[omem] 重答时找开场线索失败：", (e as Error).message); }
  passive = [replayBlock(injection, "memory.passive", passive), replayBlock(injection, "search.opening", leads)].filter(Boolean).join("\n\n");
  if (q.kind === "agent") return [`${head}${note ? `\n\n${note}` : ""}\n\n---\n\n${q.question}`, passive].filter(Boolean).join("\n\n");
  return [
    head,
    q.context ? `# 会话背景（提问前的最近 ${CONTEXT_TURNS} 轮）\n\n${q.context}` : "",
    q.dialogue ? `# 到目前为止的对话\n\n${q.dialogue}` : "",
    `# ${q.asker ?? "本人"}新消息\n\n${q.asker ?? "本人"}（${localStamp(q.asOf, app.config.timezone)}）：${q.question}`,
    note ?? "",
    passive,
  ].filter(Boolean).join("\n\n");
}

type ArmResult = { runId: string; answer: string; error: string | null; ms: number; peak: number; ai: AI | null };

export async function runArm(app: App, parent: RunContext, q: Question, label: string, opts: { injection?: ReplayArm["injection"]; view: RunView; axis: ReplayAxis | null; ai: AI; spec: AgentSpec | null; spaces?: string[] | null; skill?: SkillCandidate }): Promise<ArmResult> {
  const id = await childRun(app, parent.run.id, "replay-arm", `${label}：${q.question.replace(/\s+/g, " ")}`, q.spaceId, { baseRunId: q.run.id, axis: opts.axis, asOf: q.asOf, model: opts.ai });
  const cwd = mkdtempSync(join(tmpdir(), "omem-replay-"));
  const started = Date.now();
  let peak = 0;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ARM_MINUTES * 60_000);
  timer.unref();
  parent.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
  try {
    const task = await armTask(app, q, opts.view, opts.axis, opts.spec, opts.skill, undefined, opts.injection);
    const tools = opts.view.noPages ? REPLAY_TOOLS.filter((t) => !PAGE_TOOLS.includes(t)) : REPLAY_TOOLS;
    const res = await runRole(app, {
      role: "assistant",
      spec: opts.spec ?? undefined,
      spaceId: q.spaceId,
      spaces: opts.spaces,
      task,
      runId: id,
      cwd,
      signal: ctrl.signal,
      profileId: opts.ai.profile,
      model: opts.ai.model,
      effort: opts.ai.effort,
      userId: await studyRunUser(app, id),
      lark: { chats: [] },
      shadow: { parentRunId: id },
      replay: { view: opts.view, tools, injection: opts.injection },
      onEvent: (e: AgentEvent) => dbLater(async () => {
        if (e.type === "usage") peak = Math.max(peak, e.used);
        await addRunEvent(app, id, e.type, e);
      }),
    });
    const answer = replyOf(res).trim();
    if (res.contextUsage) peak = Math.max(peak, res.contextUsage.used);
    await finishChild(app, id, null, { answer, ai: res.ai });
    return { runId: id, answer, error: null, ms: Date.now() - started, peak, ai: res.ai };
  } catch (e) {
    const msg = ctrl.signal.aborted && !parent.signal.aborted ? `超过 ${ARM_MINUTES} 分钟，已停止` : (e as Error).message;
    await finishChild(app, id, msg, {});
    if (parent.signal.aborted) throw e;
    return { runId: id, answer: "", error: msg, ms: Date.now() - started, peak, ai: null };
  } finally {
    clearTimeout(timer);
    removeLater(cwd);
  }
}
