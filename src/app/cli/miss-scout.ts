import { Command, InvalidArgumentError } from "commander";
import type { App } from "../../core/app.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import { planMissScout, scheduleMissScout } from "../../context/wiki/miss-scout.ts";

export function missScoutCommand(command: Command, open: () => App | Promise<App>,
  runJobs: (make: (app: App) => Promise<Run[] | { runId: null; reply: string }>) => Promise<unknown>) {
  command.description("回头核查没搜到的问题，计入每日上限")
    .option("--limit <n>", "本次最多核查的回答运行数（默认 10，受每日额度和并行数限制）", value => {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1) throw new InvalidArgumentError("线索数须为正整数");
      return n;
    }, 10)
    .option("--dry-run", "只列会核查的线索，不写线索、不创建运行、不调用模型")
    .action(async opts => {
      if (opts.dryRun) {
        const app = await open();
        try { console.log(JSON.stringify(await planMissScout(app, { limit: opts.limit }), null, 2)); }
        finally { app.db.close(); }
        return;
      }
      await runJobs(async app => {
        const jobs = await scheduleMissScout(app, { limit: opts.limit });
        return jobs.length ? jobs : { runId: null, reply: "没有候选，或今日额度、并行名额已用完。" };
      });
    });
}
