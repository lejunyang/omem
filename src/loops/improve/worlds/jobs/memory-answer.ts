import { dbLater, dbTurn } from "../../../../core/db.ts";
import { replyOf } from "../../../../kernel/agent/types.ts";
import { runRole } from "../../../../kernel/agent/run/runner.ts";
import { addRunEvent } from "../../../../kernel/agent/run/runs.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { childRun, finishChild } from "../../replay/arms.ts";
import { embedMemories } from "../memory/known.ts";
import type { World } from "../inside.ts";

export type MemoryAnswerParams = { spaceId: string; questions: { id: string; question: string }[] };
/** All it may use: not the material, or it would not be the memories that are put to the test. */
const TOOLS = ["recall", "list_memory_folders"];
const AT_ONCE = 3;

/** The assistant asked each question on its own, with the memories that come by themselves and those it looks up, and nothing else. */
export async function memoryAnswer({ app, signal }: World, { spaceId, questions }: MemoryAnswerParams) {
  await embedMemories(app);
  const { userId } = await hostAccount(app), answers: { id: string; run: string; answer: string }[] = [], left = [...questions.entries()];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => dbTurn(async () => {
    for (let next = left.shift(); next; next = left.shift()) {
      const [i, { id, question }] = next, run = await childRun(app, { userId }, "eval-arm", question, spaceId, { question: id });
      try {
        const answer = replyOf(await runRole(app, { role: "assistant", userId, spaceId, spaces: [spaceId], runId: run, signal, investigationTools: TOOLS, noExtraMcp: true, onEvent: e => dbLater(() => addRunEvent(app, run, e.type, e)),
          task: `## 本人刚发来的消息\n\n${question}\n\n（“我”指本人。只凭记忆回答，这次读不到材料；直接给出答案，记忆里没有就明确说不知道。）` })).trim();
        await finishChild(app, run, null, { answer });
        answers[i] = { id, run, answer };
      } catch (e) {
        await finishChild(app, run, (e as Error).message, {});
        throw e;
      }
    }
  })));
  return { answers };
}
