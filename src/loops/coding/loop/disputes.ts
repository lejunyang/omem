import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { getTask, taskLabel, toAssistant, toDecide, taskText, updateTask, workRootOf, TASK_STATE_LABEL, type CodeTask } from "../tasks/code-tasks.ts";
import { checkArgs, checkScope, keepSession, sessionOf, withCheck } from "../branch/code-overlap.ts";
import { reviewContext, type RoundContext } from "../review/review-chain.ts";
import { namedReviewAI } from "../review/review.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { workDirOf } from "../branch/workspaces.ts";
import { requireLessonReason } from "../code-lessons.ts";

// ---- review-lead rules on a dispute ----------------------------------------------------------------
const ARBITRATE_BRIEF = [
  "# 裁决异议",
  "编码 Agent 和提出问题的评审项对下面几项有分歧：评审项看过编码 Agent 的异议后仍然坚持，编码 Agent 还是认为问题不成立。你是第三方：读双方的理由、相关代码和需求原文（拿不准就去读，不要凭印象），对每一项用 `rule_dispute` 判一次：",
  "- coder：异议成立，这一项不做。写清依据，之后的评审不再提；",
  "- reviewer：照评审的意见改。写清为什么，编码 Agent 照你写的改，不再争；",
  "- owner：分歧其实来自需求或业务上没定的事，交给本人，写出问题和两三个选项。",
  "你不改代码，也不重新评审别的地方。",
].join("\n");

/** The disputes of this round, ruled by review-lead; one it did not rule on goes to the owner. */
export async function arbitrate(app: App, run: Run, tasks: CodeTask[], rc: RoundContext) {
  const rootId = await workRootOf(app, run.id);
  const ctx = await reviewContext(app, run.id);
  rc.event("status", { text: `评审负责人裁决异议：${tasks.map((t) => taskLabel(t.seq)).join("、")}` });
  const parts = await seqMap(tasks, async (t) => {
    const history = t.notes.map((n) => `- ${n.by === "coder" ? "编码 Agent" : n.by}：${truncate(n.text, 1500)}`).join("\n");
    const diff = ctx.worktrees.map((wt) => {
      const shas = t.commits[wt.space] ?? [];
      return shas.length ? git(workDirOf(wt), ["diff", "--no-color", `${shas[0]}^`, shas.at(-1)!]).stdout : "";
    }).filter((d) => d.trim()).join("\n");
    return [await taskText(app, t), `#### 双方的说法（按时间）\n\n${history}`, diff ? `#### 这一项现在的改动\n\n\`\`\`diff\n${truncate(diff, 20000)}\n\`\`\`` : ""].filter(Boolean).join("\n\n");
  });
  try {
    await runRole(app, {
      role: "review-lead",
      reviewLead: true,
      addTools: ["rule_dispute"],
      spaceId: run.spaceId!,
      spaces: ctx.spaces,
      alsoRead: ctx.indexed,
      task: `${ARBITRATE_BRIEF}\n\n${parts.join("\n\n")}`,
      runId: rc.runId,
      ...ctx.workspace,
      signal: rc.signal,
      onEvent: (e) => rc.event(e.type, { ...e, phase: "lead", arbitrate: true }),
      profileId: app.config.agents.roles["review-lead"],
      execution: namedReviewAI(run.input as Parameters<typeof namedReviewAI>[0], "review-lead"),
    });
  } catch (e) {
    if (rc.signal.aborted) throw e;
    rc.event("status", { text: `评审负责人没能裁决：${(e as Error).message}` });
  }
  for (const t of tasks) {
    if ((await getTask(app, rootId, t.seq)).state !== "disputed") continue;
    await toAssistant(app, rootId, t.seq, "编码 Agent 和评审项有分歧，评审负责人没有给出裁决（双方的说法在“之前的情况”里）。", { by: "host", kind: "host", text: "评审负责人没有裁决" });
  }
}

/** review-lead's ruling on one dispute (rule_dispute). */
export async function ruleDispute(app: App, rootId: string, seq: number, a: { decision: "coder" | "reviewer" | "owner"; note: string; question?: string; options?: string[] }) {
  const t = await getTask(app, rootId, seq);
  if (t.state !== "disputed") throw new HttpError(400, `${taskLabel(seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，没有要裁决的异议`);
  const note = { by: "review-lead", kind: "lead" as const, text: `裁决：${{ coder: "异议成立，不做", reviewer: "照评审的意见改", owner: "交给本人" }[a.decision]}：${a.note.trim()}` };
  if (a.decision === "coder") {
    await requireLessonReason(app, `${taskLabel(seq)} `, t.origin.findings ?? [], a.note);
    await updateTask(app, rootId, seq, { state: "wontdo" }, note);
    for (const id of t.origin.findings ?? []) await run(app.db, "update review_findings set state = 'rejected', triage_note = ? where id = ?", `评审负责人裁决异议成立：${truncate(a.note, 900)}`, id);
  } else if (a.decision === "reviewer") await updateTask(app, rootId, seq, { state: "todo" }, note);
  else await toDecide(app, rootId, seq, { question: a.question!.trim(), options: a.options ?? [], why: a.note.trim(), from: "评审负责人" }, note);
  return `已裁决 ${taskLabel(seq)}：${note.text.slice(3, 40)}。`;
}

// ---- the coder asks the check that raised a task ------------------------------------------------------

/**
 * The coder is unsure what a finding means or how far to go: it asks the check that raised it, which
 * answers in its own session for this work (it remembers why it raised the finding, and its later
 * verification remembers the exchange). Both sides are noted on the task. The general `ask_agent`
 * consultation underneath (consult.ts); only the target and the session are this work's.
 */
export async function askReviewer(app: App, codeRunId: string, actorRunId: string, seq: number, question: string, userId?: string): Promise<string> {
  const run = await getRun(app, codeRunId);
  const rootId = await workRootOf(app, run.id);
  const t = await getTask(app, rootId, seq);
  if (!t.verifier) throw new HttpError(400, `${taskLabel(seq)} 不是评审问题，没有提出它的评审项可以问；对需求有疑问用 report_task 交给本人`);
  const ctx = await checkScope(app, run);
  const verifier = t.verifier;
  const { role, spec, ...args } = await checkArgs(app, rootId, verifier, run);
  await updateTask(app, rootId, seq, {}, { by: "coder", kind: "consult", text: `问${ctx.label(verifier)}：${truncate(question.trim(), 1500)}` });
  const { consultAgent } = await import("../consult.ts");
  let answer = "";
  // Its session takes one turn at a time: an answer waits for a verification it is doing.
  const reply = await withCheck(app, rootId, verifier, async () => consultAgent(app, {
    role,
    ...(spec ? { spec } : {}),
    label: `${ctx.label(verifier)}评审`,
    question: `编码 Agent 在改 ${taskLabel(seq)}（来自你提的问题）时有疑问。回答它的问题：问题在哪、为什么、改到什么程度算解决；只回答，不提交评审结论。\n\n${await taskText(app, t)}\n\n## 它的问题\n\n${question.trim()}`,
    askedBy: "编码 Agent",
    parentRunId: actorRunId,
    spaceId: run.spaceId!,
    userId: userId ?? await runUser(app, run.id),
    extra: {
      ...args,
      // Fresh at the call: a verification just before may have moved the session on.
      resumeSessionId: await sessionOf(app, rootId, verifier),
      spaces: ctx.spaces,
      alsoRead: ctx.indexed,
      ...ctx.workspace,
    },
    onDone: async (res) => {
      await keepSession(app, rootId, verifier, res.sessionId, res.contextUsage?.used);
      answer = res.reply ?? res.text;
    },
  }));
  if (answer.trim()) await updateTask(app, rootId, seq, {}, { by: verifier, kind: "consult", text: `回答：${truncate(answer.trim(), 1500)}` });
  return reply;
}
