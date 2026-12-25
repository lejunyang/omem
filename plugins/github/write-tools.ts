import type { PluginApi, PluginConnection } from "../../src/kernel/modules/plugins/types.ts";
import { GitHubError, gh, hub, issueRef, needWrite, refused, repoRef, type Hub } from "./api.ts";

/**
 * Writing on GitHub as the person who connected it (group `github-write`): pull requests and issues,
 * reviews and comments, branches and releases. Which of these wait for the owner's OK is their call
 * (设置 → 安全 → 工具审批); the ones that close, delete or publish start on “ask every time”.
 * Every call is audited by the host (src/kernel/modules/plugins/catalog/objects.ts).
 */
const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");

async function graphql<T>(h: Hub, query: string, variables: Record<string, unknown>, what: string): Promise<T> {
  const r = await gh<{ data?: T; errors?: { message: string; type?: string }[] }>(h, "/graphql", { method: "POST", body: { query, variables }, what });
  if (r.body?.errors?.length) {
    const e = r.body.errors[0];
    throw new GitHubError(`GitHub 没有完成${what}：${e.message}${e.type === "FORBIDDEN" ? "。你连接的账号在这个仓库上没有这项权限，请找仓库管理员。" : ""}`, 422);
  }
  return r.body.data as T;
}

type IssuePatch = { title?: string; body?: string; labels?: string[]; add_labels?: string[]; remove_labels?: string[]; assignees?: string[]; milestone?: number | null; reopen?: boolean };
/** Title, body, labels, assignees, milestone and reopening: the issues API, for an issue or a pull request alike. */
async function patchIssue(h: Hub, owner: string, repo: string, n: number, a: IssuePatch, label: string) {
  const done: string[] = [];
  const patch: Record<string, unknown> = {};
  if (a.title !== undefined) patch.title = a.title;
  if (a.body !== undefined) patch.body = a.body;
  if (a.labels !== undefined) patch.labels = a.labels;
  if (a.assignees !== undefined) patch.assignees = a.assignees;
  if (a.milestone !== undefined) patch.milestone = a.milestone;
  if (a.reopen) patch.state = "open";
  if (Object.keys(patch).length) {
    await gh(h, `/repos/${owner}/${repo}/issues/${n}`, { method: "PATCH", body: patch, what: `改 ${label}` });
    done.push(...Object.keys(patch).map((k) => ({ title: "标题", body: "正文", labels: "标签", assignees: "指派", milestone: "里程碑", state: "重新打开" })[k] ?? k));
  }
  if (a.add_labels?.length) {
    await gh(h, `/repos/${owner}/${repo}/issues/${n}/labels`, { method: "POST", body: { labels: a.add_labels }, what: `给 ${label} 加标签` });
    done.push(`加标签 ${a.add_labels.join("、")}`);
  }
  for (const l of a.remove_labels ?? []) {
    try {
      await gh(h, `/repos/${owner}/${repo}/issues/${n}/labels/${encodeURIComponent(l)}`, { method: "DELETE", what: `去掉标签 ${l}` });
      done.push(`去掉标签 ${l}`);
    } catch (e) {
      if ((e as GitHubError).status !== 404) throw e;
      done.push(`标签 ${l} 本来就没有`);
    }
  }
  return done;
}

export type MergeOptions = { title?: string; message?: string; sha?: string; deleteBranch?: boolean; hub?: Hub };

/**
 * Merge a pull request as the person who connected GitHub (the button on the item page, or an agent
 * under the tool's approval rung). GitHub says no when checks or reviews the branch requires are
 * missing, or the branch conflicts: that answer is passed on as it is. `sha`: only while the head is
 * still that commit; `deleteBranch`: afterwards, when the branch is in the same repository.
 */
export async function mergePullRequest(c: PluginConnection, pr: string, method: "merge" | "squash" | "rebase" = "merge", opts: MergeOptions = {}) {
  const { owner, repo, n } = issueRef(pr);
  if (c.scopes.length && !c.scopes.some((s) => s === "repo" || s === "public_repo")) throw new Error("合并要 GitHub 的 repo 权限：在账号页给 GitHub 打开“写：PR、issue、合并和 Actions”再试");
  const r = await c.fetch(`/repos/${owner}/${repo}/pulls/${n}/merge`, {
    method: "PUT",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ merge_method: method, ...(opts.title ? { commit_title: opts.title } : {}), ...(opts.message ? { commit_message: opts.message } : {}), ...(opts.sha ? { sha: opts.sha } : {}) }),
  });
  const t = await r.text();
  let body: { merged?: boolean; sha?: string; message?: string } = {};
  try { body = JSON.parse(t); } catch { /* Not JSON: the status says enough. */ }
  if (!r.ok || body.merged === false) {
    if ((r.status === 403 || r.status === 404) && opts.hub) throw await refused(opts.hub, r, t, `合并 ${owner}/${repo}#${n}`);
    const why = r.status === 405 ? "现在不能合并（检查没过、缺评审，或分支要求没满足）" : r.status === 409 ? "和目标分支有冲突，或头提交已经变了" : r.status === 403 || r.status === 404 ? "没有权限，或连接没有 repo 权限" : `HTTP ${r.status}`;
    throw new Error(`GitHub 没有合并 ${owner}/${repo}#${n}：${why}${body.message ? `（${body.message.slice(0, 200)}）` : ""}`);
  }
  let after = "";
  if (opts.deleteBranch) {
    try {
      const h: Hub = opts.hub ?? { c, ctx: null, write: true };
      const { body: p } = await gh<{ head: { ref: string; repo: { full_name: string } | null }; base: { repo: { full_name: string; default_branch: string } } }>(h, `/repos/${owner}/${repo}/pulls/${n}`, { what: "读合并后的 PR" });
      if (!p.head.repo || p.head.repo.full_name !== p.base.repo.full_name) after = "；分支在别的仓库（fork），没有删";
      else if (p.head.ref === p.base.repo.default_branch) after = "；头分支是默认分支，没有删";
      else {
        await gh(h, `/repos/${owner}/${repo}/git/refs/heads/${enc(p.head.ref)}`, { method: "DELETE", what: `删分支 ${p.head.ref}` });
        after = `；已删分支 ${p.head.ref}`;
      }
    } catch (e) {
      after = `；分支没删成：${(e as Error).message}`;
    }
  }
  return `已合并 ${owner}/${repo}#${n}${body.sha ? `，合并提交 ${body.sha.slice(0, 7)}` : ""}${after}`;
}

export function registerWriteTools(api: PluginApi) {
  const z = api.z;
  const list = z.array(z.string().min(1)).max(50);

  api.tool({
    name: "github_merge_pull_request",
    description: "合并 GitHub 上的一个 PR，以连接 GitHub 的这个人的身份。pr 写 owner/repo#编号或它的链接；method 默认 merge，可选 squash、rebase；title / message 是合并提交的标题和正文；sha 写头提交时只在头提交还是它时合并；delete_branch=true 合并后删掉同仓库的头分支。只在本人要求，或流程走到合并、检查已通过时用；GitHub 拒绝时原样告诉本人，不要换方式重试。默认每次先问本人。",
    schema: z.object({ pr: z.string().min(1), method: z.enum(["merge", "squash", "rebase"]).optional(), title: z.string().max(300).optional(), message: z.string().max(20000).optional(), sha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(), delete_branch: z.boolean().optional() }),
    write: true,
    rung: "ask",
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      await needWrite(h, "合并 PR");
      return mergePullRequest(h.c, a.pr, a.method, { title: a.title, message: a.message, sha: a.sha, deleteBranch: a.delete_branch, hub: h });
    },
  });

  api.tool({
    name: "github_pr_create",
    group: "github-write",
    write: true,
    description: "开一个 PR：repo 写 owner/repo；head 是要合入的分支（别的仓库的写 owner:branch），base 是目标分支（默认仓库的默认分支）；title、body；draft=true 开成草稿。分支要先推到 GitHub 上（推送走编码交办，不在这里）。",
    schema: z.object({ repo: z.string().min(1), head: z.string().min(1), base: z.string().optional(), title: z.string().min(1).max(256), body: z.string().max(60000).optional(), draft: z.boolean().optional(), maintainer_can_modify: z.boolean().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "开 PR");
      const base = a.base ?? (await gh<{ default_branch: string }>(h, `/repos/${owner}/${repo}`, { what: `读仓库 ${owner}/${repo}` })).body.default_branch;
      const { body: pr } = await gh<{ number: number; html_url: string; draft: boolean }>(h, `/repos/${owner}/${repo}/pulls`, { method: "POST", body: { head: a.head, base, title: a.title, ...(a.body !== undefined ? { body: a.body } : {}), ...(a.draft ? { draft: true } : {}), ...(a.maintainer_can_modify !== undefined ? { maintainer_can_modify: a.maintainer_can_modify } : {}) }, what: `开 PR（${a.head} → ${base}）` });
      return `已开 ${pr.draft ? "草稿 " : ""}PR ${owner}/${repo}#${pr.number}（${a.head} → ${base}）：${pr.html_url}`;
    },
  });

  api.tool({
    name: "github_pr_update",
    group: "github-write",
    write: true,
    description: "改一个 PR：title、body、base（目标分支）、draft（false = 转为可评审，true = 转回草稿）、labels（整组替换）/ add_labels / remove_labels、assignees（整组替换）、milestone（编号，null 去掉）、reopen=true 重新打开。只改传了的。关闭用 github_pr_close。",
    schema: z.object({ pr: z.string().min(1), title: z.string().min(1).max(256).optional(), body: z.string().max(60000).optional(), base: z.string().optional(), draft: z.boolean().optional(), labels: list.optional(), add_labels: list.optional(), remove_labels: list.optional(), assignees: list.optional(), milestone: z.number().int().nullable().optional(), reopen: z.boolean().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.pr);
      const label = `${owner}/${repo}#${n}`;
      await needWrite(h, "改 PR");
      const done: string[] = [];
      if (a.reopen) {
        await gh(h, `/repos/${owner}/${repo}/pulls/${n}`, { method: "PATCH", body: { state: "open" }, what: `重新打开 ${label}` });
        done.push("重新打开");
      }
      if (a.base !== undefined) {
        await gh(h, `/repos/${owner}/${repo}/pulls/${n}`, { method: "PATCH", body: { base: a.base }, what: `改 ${label} 的目标分支` });
        done.push(`目标分支改成 ${a.base}`);
      }
      done.push(...await patchIssue(h, owner, repo, n, { ...a, reopen: false }, label));
      if (a.draft !== undefined) {
        const { body: pr } = await gh<{ node_id: string; draft: boolean }>(h, `/repos/${owner}/${repo}/pulls/${n}`, { what: `读 ${label}` });
        if (pr.draft === a.draft) done.push(a.draft ? "本来就是草稿" : "本来就可以评审");
        else if (a.draft) {
          await graphql(h, "mutation ToDraft($id:ID!) { convertPullRequestToDraft(input:{pullRequestId:$id}) { pullRequest { isDraft } } }", { id: pr.node_id }, `把 ${label} 转回草稿`);
          done.push("转回草稿");
        } else {
          await graphql(h, "mutation Ready($id:ID!) { markPullRequestReadyForReview(input:{pullRequestId:$id}) { pullRequest { isDraft } } }", { id: pr.node_id }, `把 ${label} 转为可评审`);
          done.push("转为可评审");
        }
      }
      if (!done.length) throw new Error("没有要改的：至少传一项");
      return `已改 ${label}：${done.join("、")}。`;
    },
  });

  api.tool({
    name: "github_pr_reviewers",
    group: "github-write",
    write: true,
    description: "请求或撤回 PR 的评审人：add / remove 是 GitHub 用户名，teams_add / teams_remove 是团队的 slug（请求团队要连接有“组织和团队”权限）。",
    schema: z.object({ pr: z.string().min(1), add: list.optional(), remove: list.optional(), teams_add: list.optional(), teams_remove: list.optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.pr);
      await needWrite(h, "请求评审");
      const path = `/repos/${owner}/${repo}/pulls/${n}/requested_reviewers`;
      const done: string[] = [];
      if (a.add?.length || a.teams_add?.length) {
        await gh(h, path, { method: "POST", body: { reviewers: a.add ?? [], team_reviewers: a.teams_add ?? [] }, what: "请求评审" });
        done.push(`请了 ${[...(a.add ?? []), ...(a.teams_add ?? []).map((t) => `团队 ${t}`)].join("、")}`);
      }
      if (a.remove?.length || a.teams_remove?.length) {
        await gh(h, path, { method: "DELETE", body: { reviewers: a.remove ?? [], team_reviewers: a.teams_remove ?? [] }, what: "撤回评审请求" });
        done.push(`撤回了 ${[...(a.remove ?? []), ...(a.teams_remove ?? []).map((t) => `团队 ${t}`)].join("、")}`);
      }
      if (!done.length) throw new Error("add、remove、teams_add、teams_remove 至少给一项");
      return `${owner}/${repo}#${n}：${done.join("；")}。`;
    },
  });

  api.tool({
    name: "github_pr_review",
    group: "github-write",
    write: true,
    rung: "ask",
    description: "以连接 GitHub 的这个人的身份提交一次评审：event=approve（批准）/ request_changes（要求修改，要写 body）/ comment；body 是总评；comments 是行内评论（path、line、side 默认 RIGHT、多行加 start_line、body）；commit_id 写评审的提交（默认最新）。默认每次先问本人。",
    schema: z.object({
      pr: z.string().min(1), event: z.enum(["approve", "request_changes", "comment"]), body: z.string().max(60000).optional(), commit_id: z.string().optional(),
      comments: z.array(z.object({ path: z.string().min(1), line: z.number().int().min(1), side: z.enum(["LEFT", "RIGHT"]).optional(), start_line: z.number().int().min(1).optional(), body: z.string().min(1).max(20000) })).max(50).optional(),
    }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.pr);
      await needWrite(h, "提交评审");
      if (a.event !== "approve" && !a.body?.trim() && !a.comments?.length) throw new Error("要求修改或评论要写 body，或给行内评论");
      const comments = a.comments?.map((c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body, ...(c.start_line && c.start_line !== c.line ? { start_line: c.start_line, start_side: c.side ?? "RIGHT" } : {}) }));
      const { body: r } = await gh<{ id: number; html_url: string; state: string }>(h, `/repos/${owner}/${repo}/pulls/${n}/reviews`, { method: "POST", body: { event: a.event.toUpperCase(), ...(a.body ? { body: a.body } : {}), ...(a.commit_id ? { commit_id: a.commit_id } : {}), ...(comments?.length ? { comments } : {}) }, what: `评审 ${owner}/${repo}#${n}` });
      return `已在 ${owner}/${repo}#${n} 提交评审（${{ approve: "批准", request_changes: "要求修改", comment: "评论" }[a.event]}${comments?.length ? `，${comments.length} 条行内评论` : ""}）：${r.html_url}`;
    },
  });

  api.tool({
    name: "github_pr_close",
    group: "github-write",
    write: true,
    rung: "ask",
    description: "关闭一个 PR（不合并）。要说明原因就先用 github_comment 评论。默认每次先问本人。",
    schema: z.object({ pr: z.string().min(1) }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.pr);
      await needWrite(h, "关闭 PR");
      await gh(h, `/repos/${owner}/${repo}/pulls/${n}`, { method: "PATCH", body: { state: "closed" }, what: `关闭 ${owner}/${repo}#${n}` });
      return `已关闭 ${owner}/${repo}#${n}。`;
    },
  });

  api.tool({
    name: "github_comment",
    group: "github-write",
    write: true,
    description: "评论：target 写 owner/repo#编号（issue 或 PR）发一条普通评论；edit=<评论 id> 改自己的一条普通评论（review=true 时改行内评论）；reply_to=<行内评论 id> 在 PR 的那条行内评论下回复。评论 id 见 github_pull comments=true 或 connect_read。",
    schema: z.object({ target: z.string().min(1), body: z.string().min(1).max(60000), edit: z.number().int().optional(), review: z.boolean().optional(), reply_to: z.number().int().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.target);
      await needWrite(h, "评论");
      const base = `/repos/${owner}/${repo}`;
      if (a.edit) {
        const { body: c } = await gh<{ html_url: string }>(h, `${base}/${a.review ? "pulls" : "issues"}/comments/${a.edit}`, { method: "PATCH", body: { body: a.body }, what: `改评论 ${a.edit}` });
        return `已改评论 ${a.edit}：${c.html_url}`;
      }
      if (a.reply_to) {
        const { body: c } = await gh<{ html_url: string }>(h, `${base}/pulls/${n}/comments/${a.reply_to}/replies`, { method: "POST", body: { body: a.body }, what: `回复行内评论 ${a.reply_to}` });
        return `已回复 ${owner}/${repo}#${n} 的行内评论 ${a.reply_to}：${c.html_url}`;
      }
      const { body: c } = await gh<{ id: number; html_url: string }>(h, `${base}/issues/${n}/comments`, { method: "POST", body: { body: a.body }, what: `评论 ${owner}/${repo}#${n}` });
      return `已在 ${owner}/${repo}#${n} 评论（id ${c.id}）：${c.html_url}`;
    },
  });

  api.tool({
    name: "github_issue_create",
    group: "github-write",
    write: true,
    description: "开一个 issue：repo 写 owner/repo；title、body、labels、assignees、milestone（编号）。",
    schema: z.object({ repo: z.string().min(1), title: z.string().min(1).max(256), body: z.string().max(60000).optional(), labels: list.optional(), assignees: list.optional(), milestone: z.number().int().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "开 issue");
      const { body: i } = await gh<{ number: number; html_url: string }>(h, `/repos/${owner}/${repo}/issues`, { method: "POST", body: { title: a.title, ...(a.body !== undefined ? { body: a.body } : {}), ...(a.labels ? { labels: a.labels } : {}), ...(a.assignees ? { assignees: a.assignees } : {}), ...(a.milestone !== undefined ? { milestone: a.milestone } : {}) }, what: `在 ${owner}/${repo} 开 issue` });
      return `已开 issue ${owner}/${repo}#${i.number}：${i.html_url}`;
    },
  });

  api.tool({
    name: "github_issue_update",
    group: "github-write",
    write: true,
    description: "改一个 issue：title、body、labels（整组替换）/ add_labels / remove_labels、assignees（整组替换）、milestone（编号，null 去掉）、reopen=true 重新打开。只改传了的。关闭用 github_issue_close。",
    schema: z.object({ issue: z.string().min(1), title: z.string().min(1).max(256).optional(), body: z.string().max(60000).optional(), labels: list.optional(), add_labels: list.optional(), remove_labels: list.optional(), assignees: list.optional(), milestone: z.number().int().nullable().optional(), reopen: z.boolean().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.issue);
      await needWrite(h, "改 issue");
      const done = await patchIssue(h, owner, repo, n, a, `${owner}/${repo}#${n}`);
      if (!done.length) throw new Error("没有要改的：至少传一项");
      return `已改 ${owner}/${repo}#${n}：${done.join("、")}。`;
    },
  });

  api.tool({
    name: "github_issue_close",
    group: "github-write",
    write: true,
    rung: "ask",
    description: "关闭一个 issue：reason=completed（做完了，默认）或 not_planned（不做）。要说明就先用 github_comment 评论。默认每次先问本人。",
    schema: z.object({ issue: z.string().min(1), reason: z.enum(["completed", "not_planned"]).optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo, n } = issueRef(a.issue);
      await needWrite(h, "关闭 issue");
      await gh(h, `/repos/${owner}/${repo}/issues/${n}`, { method: "PATCH", body: { state: "closed", state_reason: a.reason ?? "completed" }, what: `关闭 ${owner}/${repo}#${n}` });
      return `已关闭 ${owner}/${repo}#${n}（${a.reason === "not_planned" ? "不做" : "做完了"}）。`;
    },
  });

  api.tool({
    name: "github_branch_create",
    group: "github-write",
    write: true,
    description: "在 GitHub 上建一个分支：branch 是新分支名，from 是从哪个分支、标签或提交开始（默认仓库的默认分支）。",
    schema: z.object({ repo: z.string().min(1), branch: z.string().min(1).max(250), from: z.string().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "建分支");
      const from = a.from ?? (await gh<{ default_branch: string }>(h, `/repos/${owner}/${repo}`, { what: `读仓库 ${owner}/${repo}` })).body.default_branch;
      const { body: c } = await gh<{ sha: string }>(h, `/repos/${owner}/${repo}/commits/${encodeURIComponent(from)}`, { what: `找 ${from}` });
      await gh(h, `/repos/${owner}/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${a.branch}`, sha: c.sha }, what: `建分支 ${a.branch}` });
      return `已在 ${owner}/${repo} 建分支 ${a.branch}（从 ${from} @${c.sha.slice(0, 7)}）。`;
    },
  });

  api.tool({
    name: "github_branch_delete",
    group: "github-write",
    write: true,
    rung: "ask",
    description: "删掉 GitHub 上的一个分支。不删默认分支；受保护的分支 GitHub 会拒绝。默认每次先问本人。",
    schema: z.object({ repo: z.string().min(1), branch: z.string().min(1) }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "删分支");
      const { body: r } = await gh<{ default_branch: string }>(h, `/repos/${owner}/${repo}`, { what: `读仓库 ${owner}/${repo}` });
      const branch = a.branch.replace(/^refs\/heads\//, "");
      if (branch === r.default_branch) throw new Error(`${branch} 是 ${owner}/${repo} 的默认分支，不删。`);
      try {
        await gh(h, `/repos/${owner}/${repo}/git/refs/heads/${enc(branch)}`, { method: "DELETE", what: `删分支 ${branch}` });
      } catch (e) {
        const status = (e as GitHubError).status;
        if (status === 422 || (status === 403 && /protected/i.test((e as Error).message))) throw new Error(`${(e as Error).message}\n${branch} 多半是受保护的分支：GitHub 不让删，要仓库管理员先在分支保护规则里放开。`);
        throw e;
      }
      return `已删 ${owner}/${repo} 的分支 ${branch}。`;
    },
  });

  const release = {
    repo: z.string().min(1), tag: z.string().min(1).max(250).optional(), target: z.string().optional().describe("tag 还不存在时从哪个分支或提交建"),
    name: z.string().max(250).optional(), body: z.string().max(125000).optional(), prerelease: z.boolean().optional(), generate_notes: z.boolean().optional().describe("让 GitHub 按合并的 PR 生成说明"),
  };
  const releaseBody = (a: { tag?: string; target?: string; name?: string; body?: string; prerelease?: boolean; generate_notes?: boolean }) => ({
    ...(a.tag ? { tag_name: a.tag } : {}), ...(a.target ? { target_commitish: a.target } : {}), ...(a.name !== undefined ? { name: a.name } : {}),
    ...(a.body !== undefined ? { body: a.body } : {}), ...(a.prerelease !== undefined ? { prerelease: a.prerelease } : {}), ...(a.generate_notes ? { generate_release_notes: true } : {}),
  });

  api.tool({
    name: "github_release_save",
    group: "github-write",
    write: true,
    description: "建或改一个草稿发布（不对外发布，也不建 tag）：不给 id 时新建（要 tag），给 id 时改那一个草稿。tag、target、name、body、prerelease、generate_notes。发布出去用 github_release_publish。发布的 id 见 github_repo what=releases。",
    schema: z.object({ ...release, id: z.number().int().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "保存发布草稿");
      if (a.id) {
        const { body: cur } = await gh<{ draft: boolean }>(h, `/repos/${owner}/${repo}/releases/${a.id}`, { what: `读发布 ${a.id}` });
        if (!cur.draft) throw new Error(`发布 ${a.id} 已经发布出去了：改已发布的发布不在这个工具里，告诉本人。`);
        const { body: r } = await gh<{ id: number; html_url: string; tag_name: string }>(h, `/repos/${owner}/${repo}/releases/${a.id}`, { method: "PATCH", body: { ...releaseBody(a), draft: true }, what: `改发布草稿 ${a.id}` });
        return `已改发布草稿 ${r.tag_name}（id ${r.id}）：${r.html_url}`;
      }
      if (!a.tag) throw new Error("新建草稿要 tag");
      const { body: r } = await gh<{ id: number; html_url: string; tag_name: string }>(h, `/repos/${owner}/${repo}/releases`, { method: "POST", body: { ...releaseBody(a), draft: true }, what: `建发布草稿 ${a.tag}` });
      return `已建发布草稿 ${r.tag_name}（id ${r.id}，还没发布）：${r.html_url}`;
    },
  });

  api.tool({
    name: "github_release_publish",
    group: "github-write",
    write: true,
    rung: "ask",
    description: "把一个发布发出去：给 id 时发布那个草稿（可顺带改 name、body 等）；不给 id 时直接建一个已发布的（要 tag）。tag 不存在时 GitHub 会在 target（默认默认分支）上建它。默认每次先问本人。",
    schema: z.object({ ...release, id: z.number().int().optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "发布");
      const r = a.id
        ? (await gh<{ id: number; html_url: string; tag_name: string }>(h, `/repos/${owner}/${repo}/releases/${a.id}`, { method: "PATCH", body: { ...releaseBody(a), draft: false }, what: `发布 ${a.id}` })).body
        : a.tag ? (await gh<{ id: number; html_url: string; tag_name: string }>(h, `/repos/${owner}/${repo}/releases`, { method: "POST", body: { ...releaseBody(a), draft: false }, what: `发布 ${a.tag}` })).body
        : null;
      if (!r) throw new Error("给草稿的 id，或给 tag 直接发布");
      return `已发布 ${owner}/${repo} 的 ${r.tag_name}（id ${r.id}）：${r.html_url}`;
    },
  });

  api.tool({
    name: "github_release_delete",
    group: "github-write",
    write: true,
    rung: "ask",
    description: "删掉一个发布（id 见 github_repo what=releases）。tag 本身留着。默认每次先问本人。",
    schema: z.object({ repo: z.string().min(1), id: z.number().int() }),
    async handler(ctx, a) {
      const h = await hub(ctx, true);
      const { owner, repo } = repoRef(a.repo);
      await needWrite(h, "删发布");
      await gh(h, `/repos/${owner}/${repo}/releases/${a.id}`, { method: "DELETE", what: `删发布 ${a.id}` });
      return `已删 ${owner}/${repo} 的发布 ${a.id}（tag 还在）。`;
    },
  });
}
