import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
// First, so that it is not first loaded from inside the inbox's own imports: a module evaluated while the
// mocked inbox is loading its original gets the original for its later dynamic import() too.
import "../../../../src/kernel/identity/connections/connect-wait.ts";
import { roleFile } from "../../../../src/kernel/agent/role-catalog.ts";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { deleteConnection, findConnection, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { rungOf, setRung } from "../../../../src/kernel/asks/approval-ladder.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { TOOL_GROUPS, expandTools } from "../../../../src/agents/tool-help.ts";
import { loadPlugins, setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { accessProblem } from "../../../../plugins/github/access.ts";
import { cleanLog, cutLog } from "../../../../plugins/github/actions.ts";
import { verdictOf } from "../../../../plugins/github/checks.ts";
import { testApp } from "../../../helpers.ts";

/**
 * The built-in GitHub plugin's everyday tools (docs/v2/adapters/connectors.md, “GitHub”): its tools split into
 * groups, the rungs they start on, the audit of every write, the logs behind a redirect, and what
 * happens when the connection lacks a scope — the person is asked, and the conversation goes on.
 */
const received: { conversationId: string; text: string; userId?: string }[] = [];
vi.mock("../../../../src/kernel/agent/session/inbox.ts", async (orig) => ({ ...(await orig<Record<string, unknown>>()), receive: async (_app: unknown, m: { conversationId: string; text: string; userId?: string }) => { received.push(m); } }));

type Call = { url: string; method: string; body: string; headers: Headers };
const calls: Call[] = [];
let routes: [string, RegExp, (c: Call) => Response][] = [];
const json = (v: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(v), { status: 200, ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
  const c = { url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "", headers: new Headers(init?.headers) };
  calls.push(c);
  const r = routes.find(([m, re]) => (m === "*" || m === c.method) && re.test(c.url));
  return r ? r[2](c) : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
}) as typeof fetch);
const on = (method: string, re: RegExp, reply: (c: Call) => Response) => { routes.unshift([method, re, reply]); };

let app: App;
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "user", userId: "owner", ...over });
const connect = (scopes: string[], userId = "owner") => storeConnection(app, { userId, provider: "connect-github", accountId: "gh1", accountName: "示例", scopes, accessToken: "tok" });
const group = (id: string) => TOOL_GROUPS.find((g) => g.id === id)?.tools ?? [];

beforeAll(async () => {
  app = await testApp();
  app.config.approvals.waitSeconds = 0;
  app.config.webUrl = "http://omem.test";
  await loadPlugins(app);
  await connect(["read:user", "repo"]);
});
afterAll(() => setAuthFetchForTests(null));

describe("分组", () => {
  it("一个插件的工具分进几组：读、写、CI；合并留在对象动作；主助手三组都有", () => {
    expect(group("github")).toEqual(["github_repo", "github_pulls", "github_pull", "github_issues", "github_search"]);
    expect(group("github-ci")).toEqual(["github_checks", "github_runs", "github_run", "github_run_rerun", "github_run_cancel", "github_workflow_dispatch"]);
    expect(group("github-write")).toHaveLength(14);
    expect(group("github-write")).not.toContain("github_merge_pull_request");
    expect(group("object-actions")).toContain("github_merge_pull_request");
    for (const g of TOOL_GROUPS) expect(g.tools.length, g.id).toBeLessThanOrEqual(15);
    const assistant = /^tools: \[(.*?)\]/m.exec(readFileSync(roleFile("assistant"), "utf8"))![1].split(", ");
    expect(expandTools(assistant)).toEqual(expect.arrayContaining(["github_pull", "github_pr_create", "github_run", "github_merge_pull_request"]));
  });

  it("停用时三组清空但留着（角色照样写得出 group:github），再启用又填回", async () => {
    await setPluginEnabled(app, "github", false);
    for (const id of ["github", "github-write", "github-ci"]) {
      expect(TOOL_GROUPS.find((g) => g.id === id)?.tools, id).toEqual([]);
    }
    expect(group("object-actions")).not.toContain("github_merge_pull_request");
    await setPluginEnabled(app, "github", true);
    expect(group("github-ci")).toHaveLength(6);
    expect(group("object-actions")).toContain("github_merge_pull_request");
  });
});

describe("跟进角色", () => {
  it("只拿到看 PR、看检查、看失败日志三个只读工具；插件停用时工具和那一节说明都没有", async () => {
    const { prepareRun } = await import("../../../../src/kernel/agent/run/runner.ts");
    const { revokeToolToken } = await import("../../../../src/agents/tools.ts");
    app.baseUrl = "http://127.0.0.1:1";
    const prepare = async () => {
      const prep = await prepareRun(app, { actor: { role: "supervisor" }, spaceId: "personal", runId: null, scene: { chat: false, kind: "supervise" } });
      await revokeToolToken(prep.token);
      return prep;
    };
    const on = await prepare();
    expect([...on.tools].filter((t) => t.startsWith("github_")).sort()).toEqual(["github_checks", "github_pull", "github_run"]);
    expect(on.system).toContain("## 已经开了 PR 的交付");
    await setPluginEnabled(app, "github", false);
    const off = await prepare();
    expect([...off.tools].filter((t) => t.startsWith("github_"))).toEqual([]);
    expect(off.system).not.toContain("已经开了 PR 的交付");
    await setPluginEnabled(app, "github", true);
  });
});

describe("插件声明分组", () => {
  it("分组要以插件 id 开头，不能占别人的组；声明的档位只种一次", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { forgetPlugin, trustPlugin } = await import("../../../../src/kernel/modules/plugins/registry.ts");
    const write = (id: string, group: string) => {
      const dir = join(app.home, "plugins", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "plugin.yaml"), `id: ${id}\nname: 示例分组\npermissions: { write: true }\n`);
      writeFileSync(join(dir, "server.mjs"), `export default function register(api) {
        api.tool({ name: "${id}_read", description: "读", schema: api.z.object({}), handler: () => "ok" });
        api.tool({ name: "${id}_send", group: "${group}", rung: "report", write: true, description: "写", schema: api.z.object({}), handler: () => "ok" });
      }`);
    };
    write("grpprobe", "grpprobe-write");
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
    await trustPlugin(app, "grpprobe", "inprocess");
    expect(group("grpprobe")).toEqual(["grpprobe_read"]);
    expect(TOOL_GROUPS.find((g) => g.id === "grpprobe-write")).toMatchObject({ label: "示例分组（write）", tools: ["grpprobe_send"] });
    expect(rungOf(app, "grpprobe_send")).toBe("report");
    forgetPlugin("grpprobe");
    expect(TOOL_GROUPS.some((g) => g.id.startsWith("grpprobe"))).toBe(false);
    write("grpbad", "github-write");
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
    await expect(trustPlugin(app, "grpbad", "inprocess")).rejects.toThrow("group 要写 grpbad");
    forgetPlugin("grpbad");
  });
});

describe("默认档位", () => {
  it("关闭、删除、发布、合并、手动触发、评审每次问；取消做完告诉；其余直接做；只种一次", async () => {
    for (const t of ["github_merge_pull_request", "github_pr_close", "github_issue_close", "github_branch_delete", "github_release_publish", "github_release_delete", "github_workflow_dispatch", "github_pr_review"]) expect(rungOf(app, t), t).toBe("ask");
    expect(rungOf(app, "github_run_cancel")).toBe("report");
    for (const t of ["github_pr_create", "github_comment", "github_branch_create", "github_run_rerun"]) expect(rungOf(app, t), t).toBe("free");
    // The owner's choice stays when the plugin loads again.
    await setRung(app, "github_pr_close", "free");
    await setRung(app, "github_pr_create", "ask");
    await setPluginEnabled(app, "github", false);
    await setPluginEnabled(app, "github", true);
    expect(rungOf(app, "github_pr_close")).toBe("free");
    expect(rungOf(app, "github_pr_create")).toBe("ask");
    await setRung(app, "github_pr_create", "free");
    await setRung(app, "github_pr_close", "ask");
  });

  it("助手调用每次问的工具时先等本人批准", async () => {
    calls.length = 0;
    const out = await callTool(ctx({ actor: "agent" }), "github_pr_close", { pr: "acme/app#3" });
    expect(out.text).toMatch(/批准|等/);
    expect(calls.filter((c) => c.url.includes("/pulls/3"))).toHaveLength(0);
    expect(await one(app.db, "select 1 from asks where tool = 'github_pr_close' and status = 'pending'")).toBeDefined();
  });
});

describe("读", () => {
  it("PR 列表带下一页的提示", async () => {
    on("GET", /\/repos\/acme\/app\/pulls\?/, () => json([{ number: 7, title: "退款改造", state: "open", user: { login: "xiaowang" }, head: { ref: "feat/refund", label: "acme:feat/refund" }, base: { ref: "main" }, labels: [{ name: "后端" }], updated_at: "2026-11-01T10:00:00Z", html_url: "https://github.com/acme/app/pull/7" }], { headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } }));
    const out = await callTool(ctx(), "github_pulls", { repo: "acme/app" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("#7 退款改造");
    expect(out.text).toContain("acme:feat/refund → main");
    expect(out.text).toContain("page=2");
  });

  it("一个 PR 的全貌：评审取每人最新，检查汇总，补丁按上限截断", async () => {
    on("GET", /\/repos\/acme\/app\/pulls\/7$/, () => json({ number: 7, title: "退款改造", state: "open", draft: false, merged: false, mergeable: false, mergeable_state: "dirty", user: { login: "xiaowang" }, created_at: "2026-11-01T10:00:00Z", head: { label: "acme:feat/refund", ref: "feat/refund", sha: "abc1234def" }, base: { ref: "main" }, commits: 2, changed_files: 2, additions: 300, deletions: 4, requested_reviewers: [{ login: "xiaolin" }], requested_teams: [], labels: [], assignees: [], body: "改退款", html_url: "https://github.com/acme/app/pull/7" }));
    on("GET", /\/pulls\/7\/reviews/, () => json([{ user: { login: "xiaolin" }, state: "CHANGES_REQUESTED" }, { user: { login: "xiaolin" }, state: "APPROVED" }, { user: { login: "xiaolin" }, state: "COMMENTED" }]));
    on("GET", /\/pulls\/7\/files/, () => json([{ filename: "src/refund.ts", status: "modified", additions: 290, deletions: 4, patch: "+".repeat(5000) }, { filename: "README.md", status: "modified", additions: 10, deletions: 0, patch: "+readme" }]));
    on("GET", /\/check-runs/, () => json({ total_count: 2, check_runs: [{ name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/runs/1" }, { name: "lint", status: "completed", conclusion: "success", html_url: null }] }));
    on("GET", /\/status$/, () => json({ state: "success", total_count: 0, statuses: [] }));
    const out = await callTool(ctx(), "github_pull", { pr: "https://github.com/acme/app/pull/7", diff: true, max: 1000 });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("有冲突");
    expect(out.text).toContain("xiaolin 批准");
    expect(out.text).toContain("等评审：xiaolin");
    expect(out.text).toContain("检查：未通过");
    expect(out.text).toContain("补丁截断");
    expect(out.text).toContain("剩下的文件没给出补丁");
  });

  it("检查的结论和 PR 对象用同一个判断", () => {
    expect(verdictOf([])).toBe("none");
    expect(verdictOf(["success", "skipped"])).toBe("passed");
    expect(verdictOf(["success", "pending"])).toBe("pending");
    expect(verdictOf(["success", "timed_out"])).toBe("failed");
  });
});

describe("Actions 日志", () => {
  it("失败任务的日志经 302 用宿主的 fetch 取，去掉时间戳和颜色码，留失败附近", async () => {
    on("GET", /\/actions\/runs\/55$/, () => json({ id: 55, name: "CI", display_title: "退款改造", status: "completed", conclusion: "failure", event: "push", head_branch: "feat/refund", head_sha: "abc1234def", html_url: "https://github.com/acme/app/actions/runs/55", created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-01T10:05:00Z" }));
    on("GET", /\/actions\/runs\/55\/jobs/, () => json({ total_count: 2, jobs: [
      { id: 900, name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/actions/runs/55/job/900", started_at: null, completed_at: null, steps: [{ name: "Checkout", status: "completed", conclusion: "success", number: 1 }, { name: "Run tests", status: "completed", conclusion: "failure", number: 2 }] },
      { id: 901, name: "lint", status: "completed", conclusion: "success", html_url: "", started_at: null, completed_at: null, steps: [] },
    ] }));
    on("GET", /\/actions\/jobs\/900\/logs$/, () => new Response(null, { status: 302, headers: { location: "https://logs.example.test/job/900?sig=abc" } }));
    const noise = Array.from({ length: 200 }, (_, i) => `2026-11-01T10:00:${String(i % 60).padStart(2, "0")}.1234567Z 第 ${i} 行`).join("\n");
    on("GET", /^https:\/\/logs\.example\.test\/job\/900/, () => new Response(`${noise}\n2026-11-01T10:01:00.0000000Z \u001b[31m##[error]expected 200, got 500\u001b[0m\n2026-11-01T10:01:01.0000000Z ##[error]Process completed with exit code 1.\n`));
    calls.length = 0;
    const out = await callTool(ctx(), "github_run", { repo: "acme/app", run: 55, logs: "failed" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("✗ test（任务 900）");
    expect(out.text).toContain("第 2 步 Run tests：failure");
    expect(out.text).toContain("##[error]expected 200, got 500");
    expect(out.text).not.toMatch(/\u001b|2026-11-01T10:01:00/);
    expect(out.text).toContain("省略");
    // The signed address went out with no token.
    const log = calls.find((c) => c.url.startsWith("https://logs.example.test/"))!;
    expect(log.headers.get("authorization")).toBeNull();
    expect(calls.find((c) => c.url.includes("/actions/jobs/900/logs"))!.headers.get("authorization")).toBe("Bearer tok");
  });

  it("日志总长有上限", () => {
    const raw = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    expect(cutLog(raw, 3000).length).toBeLessThanOrEqual(3000 + 40);
    expect(cleanLog("2026-01-01T00:00:00.1Z \u001b[1mhi\u001b[0m")).toEqual(["hi"]);
  });
});

describe("写和审计", () => {
  it("每次写都记一条审计：谁、哪个工具、对象，不记正文；失败也记", async () => {
    on("GET", /\/repos\/acme\/app$/, () => json({ default_branch: "main", full_name: "acme/app" }));
    on("POST", /\/repos\/acme\/app\/pulls$/, () => json({ number: 12, html_url: "https://github.com/acme/app/pull/12", draft: true }, { status: 201 }));
    const out = await callTool(ctx(), "github_pr_create", { repo: "acme/app", head: "feat/refund", title: "退款改造", body: "很长的正文".repeat(100), draft: true });
    expect(out.text).toContain("已开 草稿 PR acme/app#12（feat/refund → main）");
    const row = (await auditLog(app)).find((a) => a.action === "plugin.tool.write" && a.target === "github_pr_create")!;
    expect(row).toMatchObject({ actor: "owner", detail: { plugin: "github", by: "user", ok: true, args: { repo: "acme/app", head: "feat/refund", title: "退款改造", draft: true } } });
    expect(JSON.stringify(row.detail)).not.toContain("很长的正文很长的正文");
    on("POST", /\/repos\/acme\/app\/issues\/12\/comments$/, () => json({ message: "Validation Failed", errors: [{ resource: "IssueComment", field: "body", code: "missing_field" }] }, { status: 422 }));
    const bad = await callTool(ctx(), "github_comment", { target: "acme/app#12", body: "看一下" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("IssueComment body missing_field");
    expect((await auditLog(app)).find((a) => a.target === "github_comment")).toMatchObject({ detail: { ok: false } });
  });

  it("合并由对象动作记审计，不重复记；带合并提交的标题和 sha", async () => {
    let sent = "";
    on("PUT", /\/pulls\/12\/merge$/, (c) => { sent = c.body; return json({ merged: true, sha: "fedcba98" }); });
    const out = await callTool(ctx(), "github_merge_pull_request", { pr: "acme/app#12", method: "squash", title: "退款改造 (#12)", sha: "abc1234" });
    expect(out.text).toContain("已合并 acme/app#12");
    expect(JSON.parse(sent)).toEqual({ merge_method: "squash", commit_title: "退款改造 (#12)", sha: "abc1234" });
    expect((await auditLog(app)).filter((a) => a.target === "github_merge_pull_request")).toHaveLength(0);
    expect((await auditLog(app)).some((a) => a.action === "object.action" && (a.detail as { tool?: string }).tool === "github_merge_pull_request")).toBe(true);
  });

  it("不删默认分支", async () => {
    const out = await callTool(ctx({ actor: "agent", approved: true }), "github_branch_delete", { repo: "acme/app", branch: "main" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("默认分支，不删");
  });
});

describe("权限不够", () => {
  const res = (status: number, headers: Record<string, string> = {}) => ({ status, headers: new Headers(headers) });
  it("认出缺 scope、组织限制、私有仓库、应用没装、限流和仓库权限不够", () => {
    expect(accessProblem(res(403, { "x-accepted-oauth-scopes": "repo", "x-oauth-scopes": "read:user" }), "{}", [])).toEqual({ kind: "scope", missing: ["repo"] });
    expect(accessProblem(res(403, { "x-accepted-oauth-scopes": "public_repo", "x-oauth-scopes": "repo" }), "{}", [])).toEqual({ kind: "forbidden" });
    expect(accessProblem(res(403), JSON.stringify({ message: "Although you appear to have the correct authorization credentials, the `acme` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited. For more information on these restrictions, including how to enable this app, visit https://docs.github.com/articles/restricting-access-to-your-organization-s-data/" }), ["repo"])).toMatchObject({ kind: "org", sso: false });
    expect(accessProblem(res(403, { "x-github-sso": "required; url=https://github.com/orgs/acme/sso?authorization_request=abc" }), JSON.stringify({ message: "Resource protected by organization SAML enforcement." }), ["repo"])).toEqual({ kind: "org", sso: true, link: "https://github.com/orgs/acme/sso?authorization_request=abc" });
    expect(accessProblem(res(404), "{}", ["read:user"])).toEqual({ kind: "private" });
    expect(accessProblem(res(404), "{}", [])).toBeNull();
    expect(accessProblem(res(403), JSON.stringify({ message: "Resource not accessible by integration" }), ["repo"])).toEqual({ kind: "integration" });
    expect(accessProblem(res(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" }), "{}", ["repo"])).toMatchObject({ kind: "ratelimit", retryAt: "2030-01-01T00:00:00.000Z" });
    expect(accessProblem(res(429, { "retry-after": "30" }), "{}", ["repo"])?.kind).toBe("ratelimit");
    expect(accessProblem(res(403), JSON.stringify({ message: "Must have admin rights to Repository." }), ["repo"])).toEqual({ kind: "forbidden" });
    expect(accessProblem(res(422), "{}", ["repo"])).toBeNull();
  });

  it("仓库权限不够时不发授权卡片，告诉模型去找管理员", async () => {
    on("POST", /\/repos\/acme\/locked\/issues$/, () => json({ message: "Must have push access to repository" }, { status: 403 }));
    const before = (await one<{ n: number }>(app.db, "select count(*) n from notifications"))!.n;
    const out = await callTool(ctx(), "github_issue_create", { repo: "acme/locked", title: "示例" });
    expect(out.text).toContain("找仓库管理员");
    expect((await one<{ n: number }>(app.db, "select count(*) n from notifications"))!.n).toBe(before);
  });

  it("成员缺 scope：发带链接的通知，授权回来后原会话接着做", async () => {
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    await createUser(app, { name: "小王", id: "wang" });
    await connect(["read:user"], "wang");
    const thread = await createThread(app, { spaceId: "personal-wang", channel: "web", userId: "wang" });
    const r = await createRun(app, { kind: "agent", spaceId: "personal-wang", title: "看私有仓库", input: { conversationId: thread.id }, userId: "wang" });
    on("GET", /\/repos\/acme\/secret\/pulls\?/, () => json({ message: "Not Found" }, { status: 404 }));
    const out = await callTool(ctx({ actor: "agent", runId: r.id, userId: "wang", spaceId: "personal-wang" }), "github_pulls", { repo: "acme/secret" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("http://omem.test/#/login?provider=connect-github&features=public%2Cprivate");
    expect(out.text).toContain("自动接着做");
    const notice = (await one<{ title: string; link: string }>(app.db, "select title, link from notifications where user_id = 'wang' order by rowid desc limit 1"))!;
    expect(notice.title).toContain("授权");
    expect(notice.link).toContain("provider=connect-github");
    // A write by a connection without repo is asked for before calling GitHub.
    calls.length = 0;
    const write = await callTool(ctx({ actor: "agent", runId: r.id, userId: "wang", spaceId: "personal-wang" }), "github_issue_create", { repo: "acme/secret", title: "示例" });
    expect(write.text).toMatch(/features=[^&\s]*merge/);
    expect(calls).toHaveLength(0);
    await connect(["read:user", "repo"], "wang");
    await connectionGranted(app, "wang", "connect-github");
    await expect.poll(() => received.find((m) => m.conversationId === thread.id)?.text).toContain("[授权] 小王已在");
    expect(await one(app.db, "select 1 from kv where key = 'connect_wait:wang'")).toBeUndefined();
  });

  it("本人缺 scope 也一样接着做；组织限制给 GitHub 的页面，不登记等授权", async () => {
    const { createThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { connectionGranted } = await import("../../../../src/kernel/identity/connections/connect-wait.ts");
    // Scopes of the same account add up (vault.ts): start over with only reading.
    await deleteConnection(app, (await findConnection(app, "owner", "connect-github"))!.id);
    await connect(["read:user"]);
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const r = await createRun(app, { kind: "agent", spaceId: "personal", title: "开 PR", input: { conversationId: thread.id }, userId: "owner" });
    const agent = ctx({ actor: "agent", runId: r.id });
    const out = await callTool(agent, "github_pr_create", { repo: "acme/app", head: "x", base: "main", title: "示例" });
    expect(out.text).toContain("provider=connect-github");
    await connect(["read:user", "repo"]);
    await connectionGranted(app, "owner", "connect-github");
    await expect.poll(() => received.find((m) => m.conversationId === thread.id)?.text).toContain("[授权]");
    on("GET", /\/repos\/acme\/org-locked\/issues\?/, () => json({ message: "the `acme` organization has enabled OAuth App access restrictions" }, { status: 403 }));
    await run(app.db, "delete from kv where key = 'connect_wait:owner'");
    const org = await callTool(agent, "github_issues", { repo: "acme/org-locked" });
    expect(org.text).toContain("https://github.com/settings/applications");
    expect(org.text).toContain("组织");
    expect(await one(app.db, "select 1 from kv where key = 'connect_wait:owner'")).toBeUndefined();
  });
});
