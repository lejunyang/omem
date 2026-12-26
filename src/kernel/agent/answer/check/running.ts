// 一次运行从头到尾：它退回去还没写成的那几次调用留在这里，结束前补写。runs.ts 执行每次运行都要引入它，
// 所以这里只引入很少的东西，补写本身（calls.ts）用到时才加载。
import type { RunContext } from "../../../runs/handlers.ts";
import { ResumeRunAt, stoppedMeanwhile } from "../../run/runs.ts";
import { pendingChecks } from "./store.ts";

/** 退回去的那一次调用：`write` 按原来的参数再调一次，`using` 是正在这么做；`acting` 是当时用谁的身份。 */
export type Original = { write: () => Promise<{ text: string; isError: boolean }>; acting: string | null; using: boolean };
const running = new Map<string, Map<string, Original>>();
/** 一次运行退回去的调用，按记录的 id。没有的是跑在别的运行里的（请教、复看）：没有人在结束时替它补写，只记不退。 */
export const originalsOf = (runId: string) => running.get(runId);

/** 结束前把退回去还没写成的写完。还要接着跑的（重新排队、服务重启）留着。 */
export async function withOutputs<T>(ctx: RunContext, work: () => Promise<T>): Promise<T> {
  const { app, run: { id } } = ctx;
  if (!running.has(id)) running.set(id, new Map());
  const settle = async () => {
    if ((await pendingChecks(app, id)).length) await (await import("./calls.ts")).settleOutputs(ctx);
    running.delete(id);
  };
  let result: T;
  try { result = await work(); }
  catch (e) {
    if (e instanceof ResumeRunAt && !ctx.signal.aborted) throw e;
    // 数据目录已经关上时没有地方可写，下次启动从运行的那一行接着来。
    if (app.db.isOpen && !await stoppedMeanwhile(e, ctx.signal) && app.db.isOpen) await settle();
    running.delete(id);
    throw e;
  }
  await settle();
  return result;
}
