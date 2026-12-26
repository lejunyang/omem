// 工具要写给人看的文字，写出去之前先查；没过就退回去改一次，这次运行结束前没再写的按原来的写出去。
// docs/v2/kernel/output-check.md 第 5 节。
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { now, truncate } from "../../../../core/util.ts";
import { actingAs } from "../../../identity/run-subjects.ts";
import type { RunContext } from "../../../runs/handlers.ts";
import type { ToolContext } from "../../../tools/context.ts";
import { tools, type Tool, type Writes } from "../../../tools/registry.ts";
import { quietSet } from "../../run/profiles.ts";
import { addRunEvent } from "../../runs/events.ts";
import { extraFacts } from "./facts.ts";
import type { Problem } from "./judge.ts";
import { outputLabel, pickFor, review } from "./outputs.ts";
import { originalsOf, type Original } from "./running.ts";
import { addCheck, noteRevised, pendingCheck, pendingChecks, returnedCount, settleCheck, type Pending } from "./store.ts";

type Result = Awaited<ReturnType<Original["write"]>>;
/** Agent 已经说完、正在补写的运行：工具结果没有人看，别的话不能搭在后面。 */
const closing = new Set<string>();
export const nobodyReads = (runId: string) => closing.has(runId);

/** 一次运行最多退回几次。 */
export const MAX_RETURNS = 3;
export const problemList = (problems: Problem[]) => problems.map((p, i) => `${i + 1}. ${p.text}`).join("\n");
/** 改后多出来的数字和链接，记进改后没过的几条里。 */
export const factsProblem = (extra: string[]): Problem[] => extra.length ? [{ rule: "facts", text: `多出了原来没有、也没查到过的：${extra.join("、")}`, words: extra }] : [];

/** 要不要拦：`stop` 是退回去的话（或者改用原来那一版写完的结果），`note` 接在写成以后的结果后面。`write` 用同样的参数再调一次。 */
export async function checkCall(ctx: ToolContext, tool: Tool, args: unknown, write: () => Promise<Result>): Promise<{ stop?: Result; note?: string }> {
  const { app, runId } = ctx, w = tool.writes;
  // 批准以后重新执行的那一次已经查过。
  if (!w || !runId || ctx.actor !== "agent" || ctx.approved || ctx.operationGrant || ctx.itemStepOperation) return {};
  const target = w.target(args), text = w.text(args) ?? "", originals = originalsOf(runId);
  const before = await pendingCheck(app, runId, w.output, target);
  if (before) {
    const original = originals?.get(before.id);
    return original?.using || !text ? {} : secondTry(app, runId, w, before, text, original);
  }
  const picked = text ? await pickFor(app, runId, w) : null;
  if (!picked) return {};
  const at = now(), found = await review(app, text, picked, runId);
  if (!found) return {};
  const { problems } = found, back = problems.length > 0 && picked.mode === "revise" && !!originals && await returnedCount(app, runId) < MAX_RETURNS;
  const id = await addCheck(app, { run_id: runId, at, output: w.output, target, template: picked.template.id, audience: picked.audience?.id, mode: picked.mode, text, problems, answers: found.answers,
    outcome: back ? "returned" : problems.length ? "noted" : "passed" });
  if (!problems.length) return {};
  if (!back) return { note: `\n\n（已经写出去了。写法上没做到这几条，后面写的时候注意：\n${problemList(problems)}）` };
  originals.set(id, { write, acting: actingAs(runId), using: false });
  await addRunEvent(app, runId, "status", { text: `${w.label}先没写出去，退回改一次：${problems.map(p => p.text).join("；")}` });
  return { stop: { text: `还没写出去，这几条没做到：\n${problemList(problems)}\n改好后用同样的目标${target ? `（${target}）` : ""}再调一次 ${tool.name}。`, isError: true } };
}

/** 退回以后的下一次：不再拦，再查一遍只是记下来。消息多出了没有来历的数字或链接，就写原来那一版；文档常常分几次写，只记不换。 */
async function secondTry(app: App, runId: string, w: Writes, before: Pending, text: string, original: Original | undefined) {
  const picked = await pickFor(app, runId, w), found = picked && await review(app, text, picked, runId);
  const extra = await extraFacts(app, [runId], before.text, text);
  await noteRevised(app, before.id, text, [...found?.problems ?? [], ...factsProblem(extra)]);
  if (!extra.length || w.kind === "document" || !original || original.acting !== actingAs(runId)) return {};
  original.using = true;
  const out = await original.write();
  original.using = false;
  return { stop: { ...out, text: `改后的多出了原来没有、也没查到过的内容（${extra.join("、")}），改用原来那一版写：\n${out.text}` } };
}

/** 工具真的写成了：退回去的那一次有了结果。 */
export async function wrote(ctx: ToolContext, tool: Tool, args: unknown) {
  if (!tool.writes || !ctx.runId || !tool.writes.text(args)) return;
  const before = await pendingCheck(ctx.app, ctx.runId, tool.writes.output, tool.writes.target(args));
  if (!before) return;
  const originals = originalsOf(ctx.runId);
  await settleCheck(ctx.app, before, originals?.get(before.id)?.using ? "original" : "revised");
  originals?.delete(before.id);
}

/** 退回以后改好的（或原来的）正等人批准，或者人已经答过：由那张卡片决定，不再替它写。 */
async function handedOver(app: App, runId: string, c: Pending) {
  return (await all<{ tool: string | null }>(app.db, "select tool from asks where run_id = ? and created_at >= ?", runId, c.at))
    .some(a => tools.find(t => t.name === a.tool)?.writes?.output === c.output);
}

/** Agent 说完了：退回去还没写成的按原来的写出去。它选择不说、运行被取消的不写；重启过、原来的参数已经没了的，记下没写出去。 */
export async function settleOutputs({ app, run: { id }, signal }: Pick<RunContext, "app" | "run" | "signal">) {
  const left = await pendingChecks(app, id);
  if (!left.length) return;
  const quiet = await quietSet(app, id), originals = originalsOf(id);
  const end = async (c: Pending, outcome: "dropped" | "held" | "lost", why: string) => {
    await settleCheck(app, c, outcome);
    originals?.delete(c.id);
    await addRunEvent(app, id, "status", { text: `退回的${outputLabel(c.output)}没有写出去：${why}` });
  };
  closing.add(id);
  try {
    for (const c of left) {
      const original = originals?.get(c.id);
      if (signal.aborted) await end(c, "dropped", "运行停下了");
      else if (quiet) await end(c, "dropped", "Agent 选择不说");
      else if (await handedOver(app, id, c)) await end(c, "held", "等人批准");
      else if (!original) await end(c, "lost", "服务重启过，Agent 没有再写");
      else if (original.acting !== actingAs(id)) await end(c, "lost", "写的时候用的身份已经换了");
      else {
        original.using = true;
        const out = await original.write();
        if (!originals!.has(c.id)) await addRunEvent(app, id, "status", { text: `退回的${outputLabel(c.output)}没有再写，按原来的写出去了` });
        else if (await handedOver(app, id, c)) await end(c, "held", "等人批准");
        else await end(c, "lost", truncate(out.text, 200));
      }
    }
  } finally { closing.delete(id); }
}
