import type { PluginApi } from "../../src/kernel/modules/plugins/types.ts";
import { gh, hub, issueRef, moreNote, needWrite, pageQuery, repoRef } from "./api.ts";
import { checksText, commitChecks } from "./checks.ts";
import { cutLog, failedRunSummary, jobLog, runLine, type Run } from "./actions.ts";

/**
 * Checks and GitHub Actions (group `github-ci`): what the checks of a ref or pull request say, the
 * runs, one run's failed steps and their logs; rerunning, cancelling and starting workflows.
 */
export function registerCiTools(api: PluginApi) {
  const z = api.z;
  api.tool({
    name: "github_checks",
    group: "github-ci",
    description: "看一个提交、分支、标签或 PR 的检查（check runs 和 commit statuses 合在一起）：第一行是总结论（通过 / 未通过 / 进行中 / 没有检查），下面逐项列名字、状态、结论和链接。repo + ref，或只给 pr（owner/repo#编号）。失败的 Actions 运行要看日志用 github_run。",
    schema: z.object({ repo: z.string().optional(), ref: z.string().optional(), pr: z.string().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      let owner: string, repo: string, sha: string, head: string;
      if (a.pr) {
        const r = issueRef(a.pr);
        ({ owner, repo } = r);
        const { body } = await gh<{ head: { sha: string } }>(h, `/repos/${owner}/${repo}/pulls/${r.n}`, { what: `读 ${owner}/${repo}#${r.n}` });
        sha = body.head.sha;
        head = `${owner}/${repo}#${r.n} 的检查`;
      } else {
        if (!a.repo || !a.ref) throw new Error("给 pr，或 repo 和 ref");
        ({ owner, repo } = repoRef(a.repo));
        const { body } = await gh<{ sha: string }>(h, `/repos/${owner}/${repo}/commits/${encodeURIComponent(a.ref)}`, { what: `找 ${a.ref}` });
        sha = body.sha;
        head = `${owner}/${repo}@${a.ref} 的检查`;
      }
      return checksText(await commitChecks(h.c, owner, repo, String(sha).trim()), head);
    },
  });

  api.tool({
    name: "github_runs",
    group: "github-ci",
    description: "列一个仓库的 Actions 运行：可按 branch、head_sha、workflow（文件名如 ci.yml 或 id）、status（completed / in_progress / queued / failure / success…）、event 过滤，page 翻页。workflows=true 改为列出仓库的工作流。",
    schema: z.object({ repo: z.string().min(1), branch: z.string().optional(), head_sha: z.string().optional(), workflow: z.string().optional(), status: z.string().optional(), event: z.string().optional(), workflows: z.boolean().optional(), page: z.number().int().min(1).optional(), per_page: z.number().int().min(1).max(100).optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const { owner, repo } = repoRef(a.repo);
      const page = a.page ?? 1, per = a.per_page ?? 20;
      if (a.workflows) {
        const r = await gh<{ total_count: number; workflows: { id: number; name: string; path: string; state: string }[] }>(h, `/repos/${owner}/${repo}/actions/workflows?${pageQuery({ per_page: per, page })}`, { what: `列 ${owner}/${repo} 的工作流` });
        return `${owner}/${repo} 的工作流（${r.body.total_count} 个）：\n${r.body.workflows.map((w) => `- ${w.name}（id ${w.id}，${w.path.split("/").pop()}）${w.state !== "active" ? ` · ${w.state}` : ""}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
      }
      const base = a.workflow ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(a.workflow)}/runs` : `/repos/${owner}/${repo}/actions/runs`;
      const r = await gh<{ total_count: number; workflow_runs: Run[] }>(h, `${base}?${pageQuery({ branch: a.branch, head_sha: a.head_sha, status: a.status, event: a.event, per_page: per, page })}`, { what: `列 ${owner}/${repo} 的运行` });
      return `${owner}/${repo} 的运行（共 ${r.body.total_count} 个，第 ${page} 页）：\n${r.body.workflow_runs.map((x) => `- ${runLine(x)}`).join("\n") || "（没有）"}${moreNote(r.next, page)}\n看一次运行的任务、失败步骤和日志用 github_run。`;
    },
  });

  api.tool({
    name: "github_run",
    group: "github-ci",
    description: "看一次 Actions 运行（run 写运行 id 或它的链接）：每个任务的结论、失败的步骤；logs=\"failed\" 时带上失败任务的日志（只留失败步骤附近和末尾，去掉时间戳和颜色码，总长默认约 12000 字，max 可调）。job=<任务 id> 只取那个任务的日志。",
    schema: z.object({ repo: z.string().optional(), run: z.union([z.string(), z.number()]), logs: z.enum(["failed", "none"]).optional(), job: z.number().int().optional(), max: z.number().int().min(1000).max(60000).optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(String(a.run));
      const { owner, repo } = m ? { owner: m[1], repo: m[2] } : repoRef(a.repo ?? "");
      const runId = Number(m ? m[3] : a.run);
      if (!Number.isFinite(runId)) throw new Error("run 写运行 id 或它的链接");
      const job = a.job ?? (m?.[4] ? Number(m[4]) : undefined);
      if (job) return `${owner}/${repo} 任务 ${job} 的日志（失败附近和末尾）：\n${cutLog(await jobLog(h, api.fetch, owner, repo, job), a.max ?? 12_000)}`;
      return (await failedRunSummary(h, api.fetch, owner, repo, runId, { logs: a.logs === "failed", max: a.max })).text + (a.logs === "failed" ? "" : "\n（要失败任务的日志，加 logs=\"failed\"）");
    },
  });

  api.tool({
    name: "github_run_rerun",
    group: "github-ci",
    write: true,
    description: "重跑一次 Actions 运行：默认只重跑失败的任务，all=true 全部重跑。run 写运行 id 或链接。",
    schema: z.object({ repo: z.string().optional(), run: z.union([z.string(), z.number()]), all: z.boolean().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, runId } = runOf(a);
      await needWrite(h, "重跑 Actions");
      await gh(h, `/repos/${owner}/${repo}/actions/runs/${runId}/${a.all ? "rerun" : "rerun-failed-jobs"}`, { method: "POST", body: {}, what: `重跑运行 ${runId}` });
      return `已请求${a.all ? "全部" : "只重跑失败的任务"}：${owner}/${repo} 运行 ${runId}。过一会儿用 github_run 看结果。`;
    },
  });

  api.tool({
    name: "github_run_cancel",
    group: "github-ci",
    write: true,
    rung: "report",
    description: "取消一次还在跑的 Actions 运行（run 写运行 id 或链接）。默认做完告诉本人。",
    schema: z.object({ repo: z.string().optional(), run: z.union([z.string(), z.number()]) }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, runId } = runOf(a);
      await needWrite(h, "取消 Actions 运行");
      await gh(h, `/repos/${owner}/${repo}/actions/runs/${runId}/cancel`, { method: "POST", body: {}, what: `取消运行 ${runId}` });
      return `已请求取消 ${owner}/${repo} 运行 ${runId}。`;
    },
  });

  api.tool({
    name: "github_workflow_dispatch",
    group: "github-ci",
    write: true,
    rung: "ask",
    description: "手动触发一个工作流（工作流要声明 workflow_dispatch）：workflow 写文件名（如 deploy.yml）或 id，ref 写分支或标签，inputs 是工作流声明的输入。默认每次先问本人。",
    schema: z.object({ repo: z.string().min(1), workflow: z.string().min(1), ref: z.string().min(1), inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "触发工作流");
      await gh(h, `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(a.workflow)}/dispatches`, { method: "POST", body: { ref: a.ref, ...(a.inputs ? { inputs: Object.fromEntries(Object.entries(a.inputs).map(([k, v]) => [k, String(v)])) } : {}) }, what: `触发工作流 ${a.workflow}` });
      return `已触发 ${owner}/${repo} 的工作流 ${a.workflow}（${a.ref}）。运行要几秒才出现：用 github_runs workflow=${a.workflow} 看。`;
    },
  });
}

function runOf(a: { repo?: string; run: string | number }) {
  const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)/.exec(String(a.run));
  const { owner, repo } = m ? { owner: m[1], repo: m[2] } : repoRef(a.repo ?? "");
  const runId = Number(m ? m[3] : a.run);
  if (!Number.isFinite(runId)) throw new Error("run 写运行 id 或它的链接");
  return { owner, repo, runId };
}
