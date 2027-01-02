import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { type Command, Option } from "commander";
import { waitForRun } from "../../kernel/agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { boot } from "../../main.ts";
import type { CliRuntime } from "./runtime.ts";
import { knowledgeCommands } from "./knowledge-eval.ts";
import { worldCommands } from "./worlds.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { aiLine } from "../../kernel/agent/ai/model-names.ts";

export function evaluationCommands(program: Command, runtime: CliRuntime) {
  const { home, open: openLibrary, runningServer } = runtime;
  // The improve module's commands (src/loops/improve/module.ts): refused while it is off, as cli-main.ts does for a module's own.
  const open = async () => {
    const app = await openLibrary();
    if (!moduleEnabled("improve")) {
      console.error("模块 improve 已关闭");
      app.db.close();
      process.exit(1);
    }
    return app;
  };
  const replay = program.command("replay").description("夜间复盘：回到提问时重答过去的问题，基线和只改一处的变体对比（docs/v2/loops/replay.md）");
  replay
    .command("list", { isDefault: true })
    .description("状态（定时、replay-judge 的模型、上次结果）和最近的复盘")
    .option("--limit <n>", "最多几条", Number)
    .action(async (o) => {
      const m = await import("../../loops/improve/replay.ts");
      const app = await open();
      const s = await m.replayStatus(app);
      console.log(`定时：${s.enabled ? `打开（${s.cron}）` : "关闭"} · 每晚 ${s.max} 题 · 评判：${s.judge ? await aiLine(s.judge) : "未选"}${s.judge?.sameFamilyAsAssistant ? "（和主助手同一家，评判可能偏向同类回答）" : ""}`);
      if (s.notice) console.log(s.notice);
      if (s.last) console.log(`上次：${JSON.stringify(s.last)}`);
      for (const r of await m.listReplays(app, { limit: o.limit ?? 20 }))
        console.log(`\n${r.at.slice(0, 16)} ${r.id} [${r.verdictLabel}] ${r.axis} ${r.axisLabel} · ${m.SIGNAL_LABEL[r.signal as keyof typeof m.SIGNAL_LABEL] ?? r.signal}${r.taskType ? ` · ${r.taskType}` : ""}\n  ${r.question}${r.reason ? `\n  ${r.reason}` : ""}${r.effects.map((e) => `\n  · ${e.status} ${e.effect} ${e.targetId ?? ""} ${e.note}`).join("")}`);
    });
  replay
    .command("run")
    .description("立即复盘：不带参数按选题规则挑 replay.max 题；--run 指定一次问答或档案运行，--axis 指定轴")
    .option("--run <id>", "要复盘的运行 id")
    .option("--axis <axis>", "R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1 I1（I1 需先加入 replay.plan）")
    .action(async (o) => {
      const local = await open();
      const remote = await runningServer(local);
      if (remote) {
        const res = await fetch(`${remote}/api/replays/run`, { method: "POST", headers: { "content-type": "application/json", ...(local.config.token ? { authorization: `Bearer ${local.config.token}` } : {}) }, body: JSON.stringify({ runId: o.run, axis: o.axis }) });
        const body = (await res.json()) as { skipped?: string | null; runs?: string[]; error?: string };
        if (!res.ok) throw new Error(body.error ?? res.statusText);
        console.log(body.skipped ?? (body.runs?.length ? `已排队 ${body.runs.length} 题（服务里一题一题地跑）：${body.runs.join(" ")}` : "最近没有可以复盘的问题"));
        return;
      }
      const booted = await boot(home(), { port: 0, quiet: true, background: false });
      try {
        const m = await import("../../loops/improve/replay.ts");
        const r = await m.scheduleReplays(booted.app, { runId: o.run, axis: o.axis }, (await hostAccount(booted.app)).userId);
        if (r.skipped) return void console.log(r.skipped);
        if (!r.runs.length) return void console.log("最近没有可以复盘的问题");
        for (const id of r.runs) {
          const done = await waitForRun(booted.app, id);
          console.log(`${done.status === "done" ? "✓" : "✗"} ${done.title}${done.error ? `：${done.error}` : (done.output as { summary?: string }).summary ? `\n  ${(done.output as { summary?: string }).summary}` : ""}`);
        }
      } finally {
        await booted.server.close();
      }
    });

  const evals = program.command("eval").description("评测集：把问过的问题固定成题，用不同的模型、提示词、技能重跑并对比（docs/v2/loops/evals.md）");
  /** Writes go through the running service when there is one (it holds the queue); reading uses the database directly. */
  async function evalApi<T>(local: App, method: string, path: string, body?: unknown): Promise<T | null> {
    const remote = await runningServer(local);
    if (!remote) return null;
    const res = await fetch(`${remote}${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(local.config.token ? { authorization: `Bearer ${local.config.token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const out = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(out.error ?? res.statusText);
    return out;
  }
  const evalStatusWord: Record<string, string> = { queued: "排队中", running: "进行中", done: "完成", failed: "失败" };
  const pctOf = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
  evals
    .command("list", { isDefault: true })
    .description("评测集里的题和最近的评测")
    .option("--tag <标签>", "只看带这个标签的题")
    .option("--all", "也列出过期和淘汰的题")
    .option("--limit <n>", "最多几题", Number)
    .action(async (o) => {
      const app = await open();
      const [{ listCases }, { listEvals, evalStatus, summaryLine }] = await Promise.all([import("../../loops/improve/evals/cases.ts"), import("../../loops/improve/evals/run.ts")]);
      const st = await evalStatus(app);
      console.log(`题：${st.cases.active} 道在用${st.cases.stale ? `，${st.cases.stale} 道过期` : ""}${st.cases.byAssistant ? `（其中 ${st.cases.byAssistant} 道是助手挑的）` : ""} · 评判：${st.judge ? await aiLine({ profile: st.judge.profile, model: st.judge.model }) : "未选"}`);
      if (st.notice) console.log(st.notice);
      for (const c of await listCases(app, { userId: (await hostAccount(app)).userId, status: o.all ? "all" : "active", tag: o.tag, limit: o.limit ?? 50 }))
        console.log(`\n${c.createdAt.slice(0, 10)} ${c.id} [${c.addedBy === "assistant" ? "助手挑的" : "本人收的"}${c.status !== "active" ? `，${c.status === "stale" ? "过期" : "淘汰"}` : ""}${c.complete ? "" : "，材料不全"}${c.reference || c.rubric.length ? "" : "，没有参考答案"}]${c.tags.length ? ` #${c.tags.join(" #")}` : ""}\n  ${c.title}${c.missing.map((m) => `\n  · ${m}`).join("")}`);
      const runs = await listEvals(app, { userId: (await hostAccount(app)).userId, limit: 10 });
      if (runs.length) console.log("\n最近的评测：");
      for (const r of runs) console.log(`${r.createdAt.slice(0, 16)} ${r.id} [${evalStatusWord[r.status] ?? r.status}] ${r.title}（${r.progress}/${r.cases} 题）${r.summary ? `\n  ${summaryLine(r.summary)}` : ""}`);
    });
  evals
    .command("add")
    .description("把一段会话收进评测集：冻结每一轮的证据和外部查询返回")
    .requiredOption("--run <id>", "段内任一已结束问答的运行 id")
    .addOption(new Option("--scope <scope>", "收整段会话，或只收这一轮").choices(["session", "turn"]).default("session"))
    .option("--from <id>", "从段内这一轮开始收（含这一轮）")
    .option("--to <id>", "收到段内这一轮为止（含这一轮）")
    .option("--reference <text>", "参考答案")
    .option("--point <text...>", "评分要点，可以写多条")
    .option("--tag <tags...>", "标签")
    .action(async (o) => {
      const local = await open();
      const input = { scope: o.scope, from: o.from, to: o.to, reference: o.reference, rubric: o.point, tags: o.tag };
      const { collectCase } = await import("../../loops/improve/evals/cases.ts");
      const c = (await evalApi<Awaited<ReturnType<typeof collectCase>>>(local, "POST", "/api/evals/cases", { runId: o.run, ...input })) ?? await collectCase(local, o.run, { ...input, by: "owner", userId: (await hostAccount(local)).userId });
      console.log(`已收进评测集：${c.id} ${c.title}${c.kind === "session" ? `（${c.turns.length} 轮）` : ""}\n  冻结了 ${c.materials.sources} 份材料、${c.materials.memories} 条记忆、${c.materials.pages} 个页面；外部查询 ${c.materials.calls.outside + c.materials.calls.commands} 次${c.materials.calls.lost ? `（${c.materials.calls.lost} 次没录全）` : ""}`);
      for (const m of c.missing) console.log(`  · 材料不全：${m}`);
    });
  evals
    .command("case <id>")
    .description("看一道题：参考答案、评分要点、冻结了哪些材料和哪些调用、现在还稳不稳")
    .action(async (id: string) => {
      const { caseMaterials } = await import("../../loops/improve/evals/cases.ts");
      const local = await open();
      const m = await caseMaterials(local, id, (await hostAccount(local)).userId);
      const c = m.case;
      const standing = { live: "和库里一致", frozen: "库里变了，用冻结的", gone: "没有了" } as const;
      console.log(`${c.id} ${c.title}\n提问时间：${c.asOf} · 空间 ${c.spaceId} · ${c.addedBy === "assistant" ? "助手挑的" : "本人收的"}${c.baseRunId ? ` · 来自运行 ${c.baseRunId}` : ""}`);
      console.log(`现在：${{ stable: "材料稳定", frozen: "要用冻结副本", drifted: "已经漂了" }[m.health.health]}${m.health.notes.map((n) => `\n  · ${n}`).join("")}`);
      console.log(`\n问题：${c.question}\n\n参考答案：${c.reference || "（没有）"}${c.rubric.length ? `\n评分要点：${c.rubric.map((p) => `\n  ${p.id}. ${p.text}`).join("")}` : ""}`);
      if (m.sources.length) console.log(`\n材料：${m.sources.map((s) => `\n  ${s.role === "cited" ? "引用" : "读过"} ${s.id} ${s.title}（${s.whole ? "全文" : "片段"}，${standing[s.standing]}）`).join("")}`);
      if (m.pages.length) console.log(`\n页面：${m.pages.map((p) => `\n  ${p.role === "cited" ? "引用" : "读过"} ${p.id}（${standing[p.standing]}）`).join("")}`);
      if (m.memories.length) console.log(`\n记忆：${m.memories.map((x) => `\n  ${x.role === "cited" ? "引用" : "用到"} ${x.id} ${x.content.replace(/\s+/g, " ").slice(0, 60)}`).join("")}`);
      const how = { live: "重跑时现查", replay: "按录像回答", lost: "没录全", write: "写入，不重放" } as const;
      if (m.calls.length) console.log(`\n调用：${m.calls.map((x) => `\n  ${x.t === "command" ? "$" : "·"} ${x.name} ${x.args.slice(0, 100)} → ${how[x.how as keyof typeof how]}`).join("")}`);
    });
  evals
    .command("edit <id>")
    .description("改一道题的参考答案、评分要点、标签，或固定住（漂了也留在题集里）")
    .option("--reference <text>", "参考答案")
    .option("--point <text...>", "评分要点（整组替换）")
    .option("--tag <tags...>", "标签（整组替换）")
    .option("--pin", "固定住")
    .option("--unpin", "取消固定")
    .option("--restore", "把过期的题放回题集")
    .action(async (id: string, o) => {
      const local = await open();
      const patch = { ...(o.reference !== undefined ? { reference: o.reference } : {}), ...(o.point ? { rubric: o.point } : {}), ...(o.tag ? { tags: o.tag } : {}), ...(o.pin ? { pinned: true } : o.unpin ? { pinned: false } : {}), ...(o.restore ? { status: "active" as const } : {}) };
      const { updateCase } = await import("../../loops/improve/evals/cases.ts");
      const c = (await evalApi<Awaited<ReturnType<typeof updateCase>>>(local, "PATCH", `/api/evals/cases/${id}`, patch)) ?? await updateCase(local, id, patch, (await hostAccount(local)).userId);
      console.log(`已更新 ${c.id}：${c.reference ? "有参考答案" : "没有参考答案"}，${c.rubric.length} 条评分要点${c.pinned ? "，已固定" : ""}`);
    });
  evals
    .command("rm <id>")
    .description("从评测集删掉一道题（冻结的材料一起删）")
    .action(async (id: string) => {
      const local = await open();
      if (!(await evalApi(local, "DELETE", `/api/evals/cases/${id}`))) await (await import("../../loops/improve/evals/cases.ts")).deleteCase(local, id, (await hostAccount(local)).userId);
      console.log("已删除");
    });
  evals
    .command("run")
    .description("跑一次评测：一个题集 × 一个或几个配置，同一时间并排跑")
    .option("--set <题集>", "default（在用的题）、all、tag:<标签>，或用逗号分开的题 id", "default")
    .option("--config <config...>", "每个 --config 是一套配置，字段用 ; 分开：ai=<后端>[,<模型>[,<档位>]]；role=source|@<提交>|file:<路径>；skill=+<名字>[@<提交>]|-<名字>|<名字>@<提交>；pairing=off|scout；pair-ai=<帮查后端>[,<模型>[,<档位>]]；note=<补充说明>；label=<名字>。不写就是现在的设置")
    .option("--title <text>", "这次评测的名字")
    .option("--no-wait", "排上队就返回，不等结果")
    .action(async (o) => {
      const local = await open();
      const { parseConfig, summaryLine } = await import("../../loops/improve/evals/run.ts");
      const configs = ((o.config as string[] | undefined) ?? [""]).map((c) => parseConfig(c));
      const body = { set: o.set, configs, title: o.title };
      type Started = { id: string; runId: string; cases: number; configs: { key: string; label: string }[] };
      type Shown = { status: string; progress: number; cases: number; summary: Parameters<typeof summaryLine>[0] | null };
      const viaService = await evalApi<Started>(local, "POST", "/api/evals/runs", body);
      if (viaService) {
        console.log(`评测 ${viaService.id}：${viaService.cases} 题 × ${viaService.configs.map((c) => `${c.key} ${c.label}`).join(" / ")}`);
        if (o.wait === false) return void console.log(`已排队。结果：omem eval show ${viaService.id}`);
        // The evaluation runs in the service; one poll that does not get through (the service busy or restarting) is not its end.
        for (let last = -1, missed = 0; ; ) {
          await new Promise((r) => setTimeout(r, 3000));
          const e = await evalApi<Shown>(local, "GET", `/api/evals/runs/${viaService.id}`).catch(() => null);
          if (!e) {
            if (++missed >= 40) throw new Error(`连不上 omem 服务了。评测在服务里接着跑，结果：omem eval show ${viaService.id}`);
            continue;
          }
          missed = 0;
          if (e.progress !== last) process.stderr.write(`\x1b[2m${(last = e.progress)}/${e.cases} 题\x1b[0m\n`);
          if (e.status === "done" || e.status === "failed") return void console.log(`${e.status === "done" ? "✓" : "✗"} ${e.summary ? summaryLine(e.summary) : ""}\n对照：omem eval show ${viaService.id} --compare A,B`);
        }
      }
      const booted = await boot(home(), { port: 0, quiet: true, background: false });
      try {
        const m = await import("../../loops/improve/evals/run.ts");
        const started = await m.startEval(booted.app, { ...body, userId: (await hostAccount(booted.app)).userId });
        console.log(`评测 ${started.id}：${started.cases} 题 × ${started.configs.map((c) => `${c.key} ${c.label}`).join(" / ")}`);
        const done = await waitForRun(booted.app, started.runId);
        console.log(`${done.status === "done" ? "✓" : "✗"} ${done.error ?? (done.output as { summary?: string }).summary ?? ""}\n对照：omem eval show ${started.id} --compare A,B`);
      } finally {
        await booted.server.close();
      }
    });
  evals
    .command("show <id>")
    .description("一次评测的结果；--compare A,B 按题对照两个配置")
    .option("--compare <a,b>", "对照两个配置，例如 A,B")
    .option("--json", "输出 JSON")
    .action(async (id: string, o) => {
      const app = await open();
      const m = await import("../../loops/improve/evals/run.ts");
      if (o.compare) {
        const [a, b] = String(o.compare).split(/[,\s]+/);
        const c = await m.compareConfigs(app, id, a, b, (await hostAccount(app)).userId);
        if (o.json) return void console.log(JSON.stringify(c, null, 1));
        console.log(`${c.a.key} ${c.a.label}  对  ${c.b.key} ${c.b.label}\n${c.a.key} 更好 ${c.tally.a} 题 · 持平 ${c.tally.tie} 题 · ${c.b.key} 更好 ${c.tally.b} 题${c.tally.none ? ` · ${c.tally.none} 题没比出来` : ""}`);
        const word = { met: "达到", partial: "部分", missed: "没达到" } as Record<string, string>;
        for (const r of c.rows)
          console.log(`\n${r.better === "a" ? `${c.a.key} 更好` : r.better === "b" ? `${c.b.key} 更好` : r.better === "tie" ? "持平" : "没比"}  ${r.title}  （${c.a.key} ${r.a ? (r.a.status === "done" ? pctOf(r.a.score) : r.a.status) : "—"} / ${c.b.key} ${r.b ? (r.b.status === "done" ? pctOf(r.b.score) : r.b.status) : "—"}）${r.a?.live || r.b?.live ? ` · 实时查询：${c.a.key} ${r.a?.live ?? 0} 次 / ${c.b.key} ${r.b?.live ?? 0} 次` : ""}${r.reason ? `\n  ${r.reason}` : ""}${r.points.map((p) => `\n  · 要点 ${p.id}「${p.text}」：${c.a.key} ${word[p.a]}，${c.b.key} ${word[p.b]}`).join("")}`);
        return;
      }
      const e = await m.getEval(app, id, (await hostAccount(app)).userId);
      if (o.json) return void console.log(JSON.stringify(e, null, 1));
      console.log(`${e.id} [${evalStatusWord[e.status] ?? e.status}] ${e.title}\n题集：${e.set} · ${e.progress}/${e.cases} 题 · 评判：${await aiLine({ profile: e.judge.profile, model: e.judge.model }) || "—"}${e.judge.sameFamily ? "（和被测的同一家，可能偏向同类回答）" : ""}`);
      if (e.summary) console.log(m.summaryLine(e.summary));
      for (const r of e.rows)
        console.log(`\n${r.title}${r.deleted ? "（题已删除）" : ""}${Object.values(r.results).map((x) => `\n  ${x.config} [${{ done: "完成", failed: "没跑完", skipped: "已经漂了，没计分", void: "作废" }[x.status] ?? x.status}${x.health === "frozen" ? "，用了冻结副本" : ""}] ${x.status === "done" ? `要点 ${pctOf(x.score)}` : x.error ?? x.healthNote}${x.misses.length ? `，${x.misses.length} 次查询当时没有数据` : ""}${x.live.length ? `，${x.live.length} 次实时查询（${[...new Set(x.live.map(call => call.name))].join("、")}）` : ""}`).join("")}${r.pairs.map((p) => `\n  ${p.a} 对 ${p.b}：${p.verdict === "tie" ? "持平" : `${p.verdict === "a" ? p.a : p.b} 更好`}${p.reason ? `（${p.reason}）` : ""}`).join("")}`);
    });
  evals
    .command("retrieval")
    .description("检索评测（不起 Agent）：用每道题的问题查现在的索引，看当时引用的证据排在哪（nDCG@10、Recall@10/50、MRR@10）")
    .option("--set <题集>", "default、all、tag:<标签>，或用逗号分开的题 id", "default")
    .option("--experience", "只加上提问前、本人其他会话的使用记录")
    .option("--no-rerank", "不重排，只看融合后的顺序")
    .option("--rerank-model <id>", "这次用另一个重排模型（只在这个命令的进程里生效）")
    .option("--rerank-top <n>", "重排前多少条", Number)
    .option("--no-vector", "不用向量，只用全文")
    .option("--no-fts", "不用全文，只用向量")
    .option("--fts-weight <w>", "有向量时全文那一路的权重", Number)
    .option("--json", "输出 JSON")
    .action(async (o) => {
      const app = await open();
      // These only change this process's copy of the settings: the running service keeps its own.
      if (o.rerankModel) app.config.rerank = { ...app.config.rerank, enabled: true, model: o.rerankModel };
      if (o.rerankTop) app.config.rerank = { ...app.config.rerank, top: o.rerankTop };
      const { evalRetrieval } = await import("../../loops/improve/evals/retrieval.ts");
      const routes = { ...(o.ftsWeight === undefined ? {} : { fts: o.ftsWeight as number }), ...(o.vector === false ? { vector: false, asks: false } : {}), ...(o.fts === false ? { fts: false, symbol: false, names: false } : {}) };
      const r = await evalRetrieval(app, { userId: (await hostAccount(app)).userId, set: o.set, rerank: o.rerank === false ? false : undefined, routes, experience: o.experience });
      if (o.json) return void console.log(JSON.stringify(r, null, 1));
      const p = (x: number) => (100 * x).toFixed(2);
      console.log(`${r.mode} · 共 ${r.total} 题，计分 ${r.cases} 题（其中空结果 ${r.empty} 题），未计 ${r.skipped.length} 题`);
      if (r.cases) console.log(`nDCG@10 ${p(r.ndcg10)} · Recall@10 ${p(r.recall10)} · Recall@50 ${p(r.recall50)} · MRR@10 ${p(r.mrr10)} · 平均 ${r.avgMs}ms · P95 ${r.p95Ms}ms\n前 10 条命中引用行段 ${p(r.strictRecall10)}% · 齐全 ${r.complete10}/${r.cases} 题`);
      for (const row of r.skipped) console.log(`未计 · ${row.message}  ${row.caseId}  ${row.title}`);
      for (const row of r.rows.filter((x) => x.strict10 < x.gold).slice(0, 30)) console.log(`前 10 条命中行段 ${row.strict10}/${row.gold} · 首次有效名次 ${row.firstStrictAt ?? "无"}  ${row.caseId}  ${row.title}${row.missed.length ? `\n  前 50 条也没找到 ${row.missed.slice(0, 5).join("、")}` : ""}`);
    });
  evals
    .command("collect")
    .description("现在就按每晚的规则收一次题（被本人纠正过、得到负面表情的问答），并清掉过期的工具录像")
    .action(async () => {
      const r = await (await import("../../loops/improve/evals/cases.ts")).collectNightly(await open());
      console.log(`收了 ${r.added.length} 题${r.added.length ? `：${r.added.join(" ")}` : ""}${r.retired ? `，淘汰 ${r.retired} 道最早的` : ""}${r.swept ? `，清掉 ${r.swept} 份过期的工具录像` : ""}`);
    });
  knowledgeCommands(evals, open, evalApi);
  worldCommands(evals, runtime);
}
