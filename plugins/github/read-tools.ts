import type { PluginApi } from "../../src/kernel/modules/plugins/types.ts";
import { cut, day, gh, hub, issueRef, moreNote, pageQuery, repoRef, type Hub } from "./api.ts";
import { checksText, commitChecks } from "./checks.ts";

/**
 * Reading GitHub for everyday development (group `github`): a repository's branches, commits and
 * releases, lists of pull requests and issues, one pull request in full, and search. Answers are
 * compact text for a model, each list with how to get the next page.
 */
type User = { login: string } | null;
type Label = { name: string };
type PullListItem = { number: number; title: string; state: string; draft?: boolean; user: User; head: { ref: string; label?: string }; base: { ref: string }; labels: Label[]; updated_at: string; merged_at?: string | null; html_url: string };

const who = (u: User) => u?.login ?? "已注销";
const labels = (l: Label[] | undefined) => (l?.length ? ` [${l.map((x) => x.name).join(", ")}]` : "");
const perPage = (n: number | undefined) => Math.min(Math.max(n ?? 30, 1), 100);
const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");

async function repoInfo(h: Hub, owner: string, repo: string) {
  const { body: r } = await gh<any>(h, `/repos/${owner}/${repo}`, { what: `读仓库 ${owner}/${repo}` });
  const perms = r.permissions ? Object.entries(r.permissions as Record<string, boolean>).filter(([, v]) => v).map(([k]) => k).join("、") : "不知道（这个连接读不到）";
  return [
    `${r.full_name}${r.description ? `：${r.description}` : ""}`,
    `- 默认分支 ${r.default_branch} · ${r.private ? "私有" : "公开"}${r.visibility && r.visibility !== (r.private ? "private" : "public") ? `（${r.visibility}）` : ""}${r.archived ? " · 已归档（只读）" : ""}${r.fork ? " · 是 fork" : ""}`,
    `- 你在这个仓库的权限：${perms}`,
    `- 打开的 issue 和 PR 共 ${r.open_issues_count} 个 · 星 ${r.stargazers_count} · 最近推送 ${day(r.pushed_at)}`,
    r.allow_squash_merge !== undefined ? `- 合并方式：${[r.allow_merge_commit && "merge", r.allow_squash_merge && "squash", r.allow_rebase_merge && "rebase"].filter(Boolean).join("、")}${r.delete_branch_on_merge ? "；合并后自动删分支" : ""}` : "",
    `- ${r.html_url}`,
  ].filter(Boolean).join("\n");
}

export function registerReadTools(api: PluginApi) {
  const z = api.z;
  api.tool({
    name: "github_repo",
    group: "github",
    description: "读一个 GitHub 仓库：what=info（默认）看默认分支、可见性、你的权限、是否归档；branches 列分支；tags 列标签；releases 列发布；commits 列提交（可给 ref、path、author、since）；compare 比较 base...head 的提交数、改动文件和增删行；tree 列一个目录的文件（ref、path）。repo 写 owner/repo。",
    schema: z.object({
      repo: z.string().min(1),
      what: z.enum(["info", "branches", "tags", "releases", "commits", "compare", "tree"]).optional(),
      ref: z.string().optional().describe("commits / tree：分支、标签或提交"),
      path: z.string().optional().describe("commits：只看改了这个路径的；tree：目录，默认根目录"),
      author: z.string().optional(),
      since: z.string().optional().describe("commits：ISO 时间"),
      base: z.string().optional().describe("compare：基准"),
      head: z.string().optional().describe("compare：对比的分支或提交，可写 owner:branch"),
      page: z.number().int().min(1).optional(),
      per_page: z.number().int().min(1).max(100).optional(),
    }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const { owner, repo } = repoRef(a.repo);
      const base = `/repos/${owner}/${repo}`;
      const page = a.page ?? 1, per = perPage(a.per_page);
      switch (a.what ?? "info") {
        case "info": return repoInfo(h, owner, repo);
        case "branches": {
          const r = await gh<{ name: string; protected: boolean; commit: { sha: string } }[]>(h, `${base}/branches?${pageQuery({ per_page: per, page })}`, { what: `列 ${owner}/${repo} 的分支` });
          return `${owner}/${repo} 的分支（第 ${page} 页）：\n${r.body.map((b) => `- ${b.name}${b.protected ? "（受保护）" : ""} @${b.commit.sha.slice(0, 7)}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
        }
        case "tags": {
          const r = await gh<{ name: string; commit: { sha: string } }[]>(h, `${base}/tags?${pageQuery({ per_page: per, page })}`, { what: `列 ${owner}/${repo} 的标签` });
          return `${owner}/${repo} 的标签（第 ${page} 页）：\n${r.body.map((t) => `- ${t.name} @${t.commit.sha.slice(0, 7)}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
        }
        case "releases": {
          const r = await gh<{ id: number; tag_name: string; name: string | null; draft: boolean; prerelease: boolean; published_at: string | null; created_at: string; html_url: string }[]>(h, `${base}/releases?${pageQuery({ per_page: per, page })}`, { what: `列 ${owner}/${repo} 的发布` });
          return `${owner}/${repo} 的发布（第 ${page} 页）：\n${r.body.map((x) => `- ${x.tag_name}${x.name && x.name !== x.tag_name ? ` ${x.name}` : ""}（id ${x.id}）${x.draft ? " · 草稿" : ""}${x.prerelease ? " · 预发布" : ""} · ${day(x.published_at ?? x.created_at)} · ${x.html_url}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
        }
        case "commits": {
          const r = await gh<{ sha: string; commit: { message: string; author: { name: string; date: string } | null }; author: User }[]>(h, `${base}/commits?${pageQuery({ sha: a.ref, path: a.path, author: a.author, since: a.since, per_page: per, page })}`, { what: `列 ${owner}/${repo} 的提交` });
          return `${owner}/${repo} 的提交${a.ref ? `（${a.ref}）` : ""}${a.path ? `，路径 ${a.path}` : ""}（第 ${page} 页）：\n${r.body.map((c) => `- ${c.sha.slice(0, 7)} ${c.commit.message.split("\n")[0].slice(0, 100)} · ${c.author?.login ?? c.commit.author?.name ?? ""} · ${day(c.commit.author?.date)}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
        }
        case "compare": {
          if (!a.base || !a.head) throw new Error("compare 要 base 和 head");
          const r = await gh<{ status: string; ahead_by: number; behind_by: number; total_commits: number; html_url: string; commits: { sha: string; commit: { message: string } }[]; files?: { filename: string; status: string; additions: number; deletions: number }[] }>(h, `${base}/compare/${enc(a.base)}...${enc(a.head)}?${pageQuery({ per_page: per, page })}`, { what: `比较 ${a.base}...${a.head}` });
          const c = r.body, files = c.files ?? [];
          const add = files.reduce((s, f) => s + f.additions, 0), del = files.reduce((s, f) => s + f.deletions, 0);
          return [
            `${owner}/${repo} ${a.base}...${a.head}：${c.status}，领先 ${c.ahead_by}、落后 ${c.behind_by}，共 ${c.total_commits} 个提交；本页 ${files.length} 个文件 +${add} -${del} · ${c.html_url}`,
            c.commits.length ? `提交（本页）：\n${c.commits.slice(-30).map((x) => `- ${x.sha.slice(0, 7)} ${x.commit.message.split("\n")[0].slice(0, 100)}`).join("\n")}` : "",
            files.length ? `文件：\n${files.slice(0, 300).map((f) => `- ${f.filename}（${f.status} +${f.additions} -${f.deletions}）`).join("\n")}` : "",
          ].filter(Boolean).join("\n") + moreNote(r.next, page, "（提交和文件按页给）");
        }
        case "tree": {
          const r = await gh<{ name: string; type: string; size: number; path: string }[] | { type: string }>(h, `${base}/contents/${a.path ? enc(a.path.replace(/^\/+|\/+$/g, "")) : ""}${a.ref ? `?ref=${encodeURIComponent(a.ref)}` : ""}`, { what: `列 ${a.path || "根目录"}` });
          if (!Array.isArray(r.body)) return `${a.path} 是一个文件，不是目录：用 connect_read（kind=file，id=${owner}/${repo}/${a.path}${a.ref ? `@${a.ref}` : ""}）读它。`;
          const list = [...r.body].sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name) : x.type === "dir" ? -1 : 1));
          return `${owner}/${repo}/${a.path ?? ""}${a.ref ? `@${a.ref}` : ""}（${list.length} 项）：\n${list.slice(0, 500).map((f) => `- ${f.type === "dir" ? `${f.name}/` : `${f.name}（${f.size} 字节）`}`).join("\n")}${list.length > 500 ? "\n（只列了前 500 项）" : ""}\n读文件用 connect_read（kind=file，id=owner/repo/路径[@分支]）。`;
        }
      }
    },
  });

  api.tool({
    name: "github_pulls",
    group: "github",
    description: "列一个仓库的 PR：state（open 默认 / closed / all）、base、head（owner:branch）、author、label、sort（created / updated / popularity / long-running）、page。看单个 PR 的全貌用 github_pull。",
    schema: z.object({
      repo: z.string().min(1),
      state: z.enum(["open", "closed", "all"]).optional(),
      base: z.string().optional(), head: z.string().optional(), author: z.string().optional(), label: z.string().optional(),
      sort: z.enum(["created", "updated", "popularity", "long-running"]).optional(),
      direction: z.enum(["asc", "desc"]).optional(),
      page: z.number().int().min(1).optional(), per_page: z.number().int().min(1).max(100).optional(),
    }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const { owner, repo } = repoRef(a.repo);
      const page = a.page ?? 1;
      let items: PullListItem[], next: boolean;
      if (a.author || a.label) {
        // The pulls list has no author or label filter: search does.
        const q = [`repo:${owner}/${repo}`, "is:pr", a.state && a.state !== "all" ? `is:${a.state}` : a.state ? "" : "is:open", a.author ? `author:${a.author}` : "", a.label ? `label:"${a.label}"` : "", a.base ? `base:${a.base}` : "", a.head ? `head:${a.head.replace(/^[^:]+:/, "")}` : ""].filter(Boolean).join(" ");
        const sort = a.sort === "updated" ? "updated" : a.sort === "created" ? "created" : undefined;
        const r = await gh<{ total_count: number; items: { number: number; title: string; state: string; draft?: boolean; user: User; labels: Label[]; updated_at: string; html_url: string; pull_request?: { merged_at?: string | null } }[] }>(h, `/search/issues?${pageQuery({ q, sort, order: a.direction, per_page: perPage(a.per_page), page })}`, { what: "搜 PR" });
        return `${owner}/${repo} 的 PR（${q}，共 ${r.body.total_count} 个，第 ${page} 页）：\n${r.body.items.map((p) => `- #${p.number} ${p.title}${p.draft ? "（草稿）" : ""} · ${p.pull_request?.merged_at ? "已合并" : p.state} · ${who(p.user)}${labels(p.labels)} · 更新 ${day(p.updated_at)}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
      }
      const r = await gh<PullListItem[]>(h, `/repos/${owner}/${repo}/pulls?${pageQuery({ state: a.state, base: a.base, head: a.head, sort: a.sort, direction: a.direction, per_page: perPage(a.per_page), page })}`, { what: `列 ${owner}/${repo} 的 PR` });
      items = r.body; next = r.next;
      return `${owner}/${repo} 的 PR（${a.state ?? "open"}，第 ${page} 页）：\n${items.map((p) => `- #${p.number} ${p.title}${p.draft ? "（草稿）" : ""} · ${p.merged_at ? "已合并" : p.state} · ${who(p.user)} · ${p.head.label ?? p.head.ref} → ${p.base.ref}${labels(p.labels)} · 更新 ${day(p.updated_at)}`).join("\n") || "（没有）"}${moreNote(next, page)}`;
    },
  });

  api.tool({
    name: "github_pull",
    group: "github",
    description: "一个 PR 的全貌：标题正文、分支、能不能合并（冲突）、草稿、每个评审人最新的评审结论、被请求的评审人、检查汇总、改动文件和增删行。diff=true 带截断的补丁，comments=true 带行内评论。pr 写 owner/repo#编号或链接。PR 下的普通讨论用 connect_read（kind=issue）读。",
    schema: z.object({ pr: z.string().min(1), diff: z.boolean().optional(), comments: z.boolean().optional(), max: z.number().int().min(1000).max(60000).optional().describe("diff 和评论合计最多多少字，默认 12000") }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const { owner, repo, n } = issueRef(a.pr);
      const base = `/repos/${owner}/${repo}`;
      const { body: pr } = await gh<any>(h, `${base}/pulls/${n}`, { what: `读 ${owner}/${repo}#${n}` });
      const max = a.max ?? 12_000;
      const latest = new Map<string, string>();
      let reviewsComplete = false;
      for (let page = 1; page <= 5; page++) {
        const r = await gh<{ user: User; state: string; submitted_at?: string }[]>(h, `${base}/pulls/${n}/reviews?per_page=100&page=${page}`, { what: "读评审" });
        for (const x of r.body) if (x.user && x.state !== "PENDING" && (x.state !== "COMMENTED" || !latest.has(x.user.login))) latest.set(x.user.login, x.state);
        if (!r.next) { reviewsComplete = true; break; }
      }
      const files: { filename: string; status: string; additions: number; deletions: number; patch?: string }[] = [];
      let filesMore = false;
      for (let page = 1; page <= 3; page++) {
        const r = await gh<typeof files>(h, `${base}/pulls/${n}/files?per_page=100&page=${page}`, { what: "读改动文件" });
        files.push(...r.body);
        if (!r.next) break;
        if (page === 3) filesMore = true;
      }
      const checks = await commitChecks(h.c, owner, repo, pr.head.sha);
      const mergeable = pr.merged ? "已合并" : pr.state === "closed" ? "已关闭" : pr.mergeable === null ? "GitHub 还在算（过一会儿再读）" : pr.mergeable ? `可以合并（${pr.mergeable_state}）` : `不能直接合并（${pr.mergeable_state === "dirty" ? "有冲突" : pr.mergeable_state}）`;
      const requested = [...(pr.requested_reviewers ?? []).map((u: { login: string }) => u.login), ...(pr.requested_teams ?? []).map((t: { slug: string }) => `团队 ${t.slug}`)];
      const out = [
        `${owner}/${repo}#${n} ${pr.title}`,
        `- ${pr.draft ? "草稿 · " : ""}${pr.merged ? `已合并（${day(pr.merged_at)}，${pr.merged_by?.login ?? ""}）` : pr.state === "open" ? "打开" : `已关闭（${day(pr.closed_at)}）`} · 作者 ${who(pr.user)} · ${day(pr.created_at)}`,
        `- ${pr.head.label} → ${pr.base.ref}，头提交 ${pr.head.sha.slice(0, 7)} · ${pr.commits} 个提交，${pr.changed_files} 个文件 +${pr.additions} -${pr.deletions}`,
        `- 合并：${mergeable}`,
        `- 评审：${latest.size ? [...latest].map(([u, s]) => `${u} ${s === "APPROVED" ? "批准" : s === "CHANGES_REQUESTED" ? "要求修改" : s === "DISMISSED" ? "已撤销" : "评论"}`).join("、") : "还没有"}${reviewsComplete ? "" : "（评审太多，只看了前 500 条）"}`,
        requested.length ? `- 等评审：${requested.join("、")}` : "",
        pr.labels?.length ? `- 标签：${pr.labels.map((l: Label) => l.name).join("、")}` : "",
        pr.assignees?.length ? `- 指派：${pr.assignees.map((u: { login: string }) => u.login).join("、")}` : "",
        pr.milestone ? `- 里程碑：${pr.milestone.title}` : "",
        `- ${checksText(checks, "检查")}`.replace(/\n/g, "\n  "),
        `- ${pr.html_url}`,
        "",
        cut(pr.body?.trim() || "（没有描述）", 4000, "要全文用 connect_read（kind=issue）读这个 PR"),
        "",
        `## 改动文件（${files.length}${filesMore ? "+，只列了前 300 个" : ""}）`,
        files.map((f) => `- ${f.filename}（${f.status} +${f.additions} -${f.deletions}）`).join("\n"),
      ];
      let budget = max;
      if (a.diff) {
        const parts: string[] = [];
        for (const f of files) {
          if (budget <= 0) { parts.push(`…（剩下的文件没给出补丁；把 max 调大，或用 github_repo what=compare 看）`); break; }
          const patch = f.patch ?? "（二进制或太大，GitHub 没给补丁）";
          const piece = patch.length > budget ? `${patch.slice(0, budget)}\n…（这个文件的补丁截断了）` : patch;
          budget -= piece.length;
          parts.push(`### ${f.filename}\n${piece}`);
        }
        out.push("", "## 补丁", parts.join("\n\n"));
      }
      if (a.comments) {
        const list: { id: number; user: User; path: string; line: number | null; original_line?: number | null; body: string; in_reply_to_id?: number; created_at: string }[] = [];
        let more = false;
        for (let page = 1; page <= 3; page++) {
          const r = await gh<typeof list>(h, `${base}/pulls/${n}/comments?per_page=100&page=${page}`, { what: "读行内评论" });
          list.push(...r.body);
          if (!r.next) break;
          if (page === 3) more = true;
        }
        const text = list.map((c) => `- [${c.id}] ${who(c.user)} · ${c.path}:${c.line ?? c.original_line ?? "?"}${c.in_reply_to_id ? `（回复 ${c.in_reply_to_id}）` : ""} · ${day(c.created_at)}：${c.body.replace(/\s+/g, " ").slice(0, 500)}`).join("\n");
        out.push("", `## 行内评论（${list.length}${more ? "+" : ""}）`, cut(text || "（没有）", Math.max(budget, 2000), "评论太多，给 max 调大"));
      }
      return out.filter((x) => x !== "").join("\n").replace(/\n## /g, "\n\n## ");
    },
  });

  api.tool({
    name: "github_issues",
    group: "github",
    description: "列一个仓库的 issue（不含 PR）：state（open 默认 / closed / all）、labels（逗号分隔）、assignee、creator、since（ISO 时间）、page。读单个 issue 和讨论用 connect_read（kind=issue）。",
    schema: z.object({
      repo: z.string().min(1), state: z.enum(["open", "closed", "all"]).optional(),
      labels: z.string().optional(), assignee: z.string().optional(), creator: z.string().optional(), since: z.string().optional(),
      sort: z.enum(["created", "updated", "comments"]).optional(), direction: z.enum(["asc", "desc"]).optional(),
      page: z.number().int().min(1).optional(), per_page: z.number().int().min(1).max(100).optional(),
    }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const { owner, repo } = repoRef(a.repo);
      const page = a.page ?? 1;
      const r = await gh<{ number: number; title: string; state: string; user: User; labels: Label[]; assignees?: { login: string }[]; comments: number; updated_at: string; pull_request?: unknown }[]>(h, `/repos/${owner}/${repo}/issues?${pageQuery({ state: a.state, labels: a.labels, assignee: a.assignee, creator: a.creator, since: a.since, sort: a.sort, direction: a.direction, per_page: perPage(a.per_page), page })}`, { what: `列 ${owner}/${repo} 的 issue` });
      const list = r.body.filter((i) => !i.pull_request);
      const skipped = r.body.length - list.length;
      return `${owner}/${repo} 的 issue（${a.state ?? "open"}，第 ${page} 页${skipped ? `，这一页另有 ${skipped} 个 PR 已略过` : ""}）：\n${list.map((i) => `- #${i.number} ${i.title} · ${i.state} · ${who(i.user)}${labels(i.labels)}${i.assignees?.length ? ` · 指派 ${i.assignees.map((u) => u.login).join("、")}` : ""} · ${i.comments} 条评论 · 更新 ${day(i.updated_at)}`).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
    },
  });

  api.tool({
    name: "github_search",
    group: "github",
    description: "在 GitHub 上搜：kind=code（代码）/ issues（issue 和 PR，is:pr 只要 PR）/ commits / repos；q 用 GitHub 的搜索语法（如 \"retry in:file language:ts\"、\"is:open label:bug\"）；repo 写 owner/repo 时只在这个仓库里搜。",
    schema: z.object({ kind: z.enum(["code", "issues", "commits", "repos"]), q: z.string().min(1), repo: z.string().optional(), sort: z.string().optional(), order: z.enum(["asc", "desc"]).optional(), page: z.number().int().min(1).optional(), per_page: z.number().int().min(1).max(100).optional() }),
    async handler(ctx, a) {
      const h = await hub(ctx);
      const q = a.repo ? `${a.q} repo:${repoRef(a.repo).owner}/${repoRef(a.repo).repo}` : a.q;
      const page = a.page ?? 1;
      const path = { code: "code", issues: "issues", commits: "commits", repos: "repositories" }[a.kind];
      const r = await gh<{ total_count: number; incomplete_results?: boolean; items: any[] }>(h, `/search/${path}?${pageQuery({ q, sort: a.sort, order: a.order, per_page: perPage(a.per_page), page })}`, { what: "搜索", accept: a.kind === "code" ? "application/vnd.github.text-match+json" : undefined });
      const line = (x: any) =>
        a.kind === "code" ? `- ${x.repository.full_name}/${x.path}${x.text_matches?.[0]?.fragment ? `：${String(x.text_matches[0].fragment).replace(/\s+/g, " ").slice(0, 160)}` : ""}`
        : a.kind === "issues" ? `- ${x.repository_url.replace("https://api.github.com/repos/", "")}#${x.number} ${x.title} · ${x.pull_request ? "PR" : "issue"} · ${x.state} · ${x.user?.login ?? ""} · 更新 ${day(x.updated_at)}`
        : a.kind === "commits" ? `- ${x.repository.full_name}@${x.sha.slice(0, 7)} ${String(x.commit.message).split("\n")[0].slice(0, 100)} · ${x.author?.login ?? x.commit.author?.name ?? ""} · ${day(x.commit.author?.date)}`
        : `- ${x.full_name}${x.description ? `：${String(x.description).slice(0, 100)}` : ""} · ${x.private ? "私有" : "公开"} · 星 ${x.stargazers_count} · 更新 ${day(x.updated_at)}`;
      return `搜索 ${a.kind}「${q}」：共 ${r.body.total_count} 个${r.body.incomplete_results ? "（GitHub 说结果不完整）" : ""}，第 ${page} 页：\n${r.body.items.map(line).join("\n") || "（没有）"}${moreNote(r.next, page)}`;
    },
  });
}
