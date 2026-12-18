import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { moduleList } from "../../../src/app/module-list.ts";

it("模块已接管的任务不再由共用入口重复登记", () => {
  const methods = {
    registerHandler: new Set(moduleList.flatMap(m => m.adopts?.runKinds ?? [])),
    registerScheduleKind: new Set(moduleList.flatMap(m => m.adopts?.schedules ?? [])),
  };
  for (const entry of ["src/main.ts", "src/kernel/agent/jobs.ts", "src/kernel/agent/jobs/periodic.ts"]) {
    const source = readFileSync(new URL("../../../" + entry, import.meta.url), "utf8");
    for (const [, method, name] of source.matchAll(/(registerHandler|registerScheduleKind)\(["']([^"']+)["']/g))
      expect(methods[method as keyof typeof methods].has(name), `${entry}: ${name}`).toBe(false);
  }
});

it("原生 Node 启动能切换同一库的编码、规则和督办登记；历史 cron 及通用任务仍保留", () => {
  const source = `
    import assert from "node:assert/strict";
    import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { App } from "./src/core/app.ts";
    import { run, one } from "./src/core/db.ts";
    import { boot } from "./src/main.ts";
    import { stopWorker } from "./src/kernel/agent/run/runs.ts";
    import { handlers } from "./src/kernel/runs/handlers.ts";
    import { extensions, workHeartbeatPhases } from "./src/kernel/modules/extension-points.ts";
    import { ensureDefaultSchedules, listSchedules, triggerSchedule } from "./src/kernel/runs/scheduler.ts";
    import { refreshThreads } from "./src/loops/coding/review/review-sync.ts";
    import { settleCodeWorks } from "./src/loops/coding/branch/code-branch.ts";
    const home = mkdtempSync(join(tmpdir(),"omem-r3-registration-"));
    const config = disabled => writeFileSync(join(home,"config.json"), JSON.stringify({modules:{disabled}}));
    try {
      config(["lark","telegram","onebot"]);
      const app = App.open(home);
      ensureDefaultSchedules(app);
      run(app.db, "update schedules set cron=?,enabled=0,last_run_at=? where id=?", "*/5 * * * *", "2026-01-01T00:00:00Z", "review-thread-sync");
      app.db.close();
      const blocked = ["coding","rules","supervise"];
      const state = one => one && { cron:one.cron, enabled:one.enabled, last_run_at:one.last_run_at };
      const ordinary = ["commit-claim","item-follow"];
      let reopened = false;
      for (const off of [true,false,true]) {
        config(["lark","telegram","onebot",...(off ? [...blocked,"flows"] : [])]);
        const { app, server } = await boot(home,{port:0,host:"127.0.0.1",background:false,quiet:true});
        try {
          for (const k of ["code","review","req-split","rule-fire","rule-script","supervise","brief"]) assert.equal(handlers.has(k),!off,k);
          for (const k of ["first-look","heartbeat","wake","agent","study-trial"]) assert(handlers.has(k),k);
          assert.equal(extensions("beforeWorkRecovery").length,off ? 0 : 1);
          const phases=extensions("workHeartbeat").map(step=>step.phase);
          assert.deepEqual(workHeartbeatPhases.filter(p=>phases.includes(p)),off?ordinary:workHeartbeatPhases);
          const schedules=listSchedules(app);
          for (const k of ["review-thread-sync","weekly-report","brief"]) assert.equal(schedules.filter(s=>s.id===k).length,off?0:1,k);
          if (off) {
            assert.equal(triggerSchedule(app,"review-thread-sync"),false);
            assert.equal(triggerSchedule(app,"weekly-report"),false);
            // 不允许任何查询，避免无平台夹具时误把“查了但无结果”算成跳过。
            const fail = new Proxy({}, {get(){throw Error("关闭的编码功能读取了应用或数据库");}});
            assert.deepEqual(await refreshThreads(fail),{refreshed:0,failed:0});
            assert.deepEqual(await settleCodeWorks(fail),{pushed:[],superseded:[]});
          }
          assert.deepEqual(state(one(app.db,"select cron,enabled,last_run_at from schedules where id='review-thread-sync'")),
            {cron:off && !reopened?"*/5 * * * *":"4-59/5 * * * *",enabled:0,last_run_at:"2026-01-01T00:00:00Z"});
          if(!off) reopened=true;
        } finally { await server.close(); await stopWorker(app); app.db.close(); }
      }
    } finally { rmSync(home,{recursive:true,force:true}); }
    process.exit(0);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", source], { cwd: new URL("../../../", import.meta.url), timeout: 25_000, stdio: "pipe" });
}, 30_000);
