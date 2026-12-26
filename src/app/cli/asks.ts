import { Command, InvalidArgumentError } from "commander";
import type { App } from "../../core/app.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import { planAsksBackfill, scheduleAsksBackfill } from "../../context/search/asks/asks-backfill.ts";

type RunBackfillJobs = (make: (app: App) => Run[] | { runId: null; reply: string } | Promise<Run[] | { runId: null; reply: string }>) => Promise<unknown>;

export function asksBackfillCommand(command: Command, open: () => App | Promise<App>, runJobs: RunBackfillJobs) {
  command.description("补写问法，计入每日上限；只补没有问法的对象")
    .option("-s, --space <id>", "只补这个空间")
    .option("--limit <n>", "本次最多处理多少个页面或记忆（仍受每日运行上限约束）", value => {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1) throw new InvalidArgumentError("对象数须为正整数");
      return n;
    }, 20)
    .option("--dry-run", "按对象总数和每日剩余额度列候选，不创建运行、不调用模型")
    .action(async (opts) => {
      const options = { spaceId: opts.space, limit: opts.limit };
      if (opts.dryRun) {
        const app = await open();
        try { console.log(JSON.stringify((await planAsksBackfill(app, options)).flat(), null, 2)); }
        finally { app.db.close(); }
        return;
      }
      await runJobs(async app => {
        const jobs = await scheduleAsksBackfill(app, options);
        return jobs.length ? jobs : { runId: null, reply: "没有候选，或已到今天的补写上限。" };
      });
    });
}
