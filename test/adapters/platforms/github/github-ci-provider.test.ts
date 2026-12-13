import { describe, expect, it, vi } from "vitest";
import { checkRunState, dropRunnerNoise, githubCi, githubRemote, logExcerpt, overall, SUMMARY_LIMIT } from "../../../../plugins/github/ci.ts";
import { cutLog } from "../../../../plugins/github/actions.ts";
import type { CallContext, PluginConnection } from "../../../../src/kernel/modules/plugins/types.ts";

const sha = "c".repeat(40);
function ctx(fetch: PluginConnection["fetch"] | null): CallContext {
  return { userId: "owner", spaceId: "shop", signal: AbortSignal.timeout(15000),
    connection: async () => (fetch ? { account: "sample", scopes: [], base: null, fetch } : null) };
}
const json = (body: unknown) => Response.json(body);
const run = (name: string, conclusion: string | null, slug = "github-actions") => ({ id: name.length, name, status: conclusion ? "completed" : "in_progress", conclusion, html_url: `https://github.com/acme/app/runs/${name}`, app: { slug } });

/** A fake GitHub: check runs, statuses, workflow runs, jobs and logs by path. */
function github(o: { runs?: unknown[]; statuses?: unknown[]; workflows?: unknown[]; jobs?: Record<number, unknown[]>; logs?: Record<number, string> }) {
  return vi.fn<PluginConnection["fetch"]>(async (path) => {
    if (path.includes("/check-runs")) return json({ total_count: (o.runs ?? []).length, check_runs: o.runs ?? [] });
    if (path.includes("/status")) return json({ state: "pending", total_count: (o.statuses ?? []).length, statuses: o.statuses ?? [] });
    if (path.includes("/actions/runs?")) return json({ workflow_runs: o.workflows ?? [] });
    const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(path);
    if (jobs) return json({ jobs: o.jobs?.[Number(jobs[1])] ?? [] });
    const log = /\/actions\/jobs\/(\d+)\/logs/.exec(path);
    if (log) return new Response(null, { status: 302, headers: { location: `https://logs.example.org/job/${log[1]}` } });
    return new Response("not found", { status: 404 });
  });
}

describe("GitHub 的 CI 提供者", () => {
  it("认三种远端地址，别的平台不认", () => {
    expect(githubRemote("https://github.com/acme/app.git")).toBe("acme/app");
    expect(githubRemote("https://github.com/acme/app")).toBe("acme/app");
    expect(githubRemote("https://x-access-token:abc@github.com/acme/app.git")).toBe("acme/app");
    expect(githubRemote("git@github.com:acme/app.git")).toBe("acme/app");
    expect(githubRemote("ssh://git@github.com/acme/app")).toBe("acme/app");
    expect(githubRemote("ssh://git@github.com:22/acme/my.app.git")).toBe("acme/my.app");
    expect(githubRemote("https://gitlab.example.org/acme/app.git")).toBeNull();
    expect(githubRemote("git@example.org:acme/app.git")).toBeNull();
  });

  it("各种检查组合的总状态", () => {
    const s = (status: string, conclusion: string | null) => checkRunState({ status, conclusion });
    expect([s("queued", null), s("completed", "success"), s("completed", "neutral"), s("completed", "skipped"), s("completed", "timed_out"), s("completed", "cancelled")])
      .toEqual(["pending", "success", "skipped", "skipped", "failure", "failure"]);
    expect(overall([])).toBe("none");
    expect(overall([{ name: "a", state: "skipped" }, { name: "b", state: "skipped" }])).toBe("success");
    expect(overall([{ name: "a", state: "failure" }, { name: "b", state: "pending" }])).toBe("pending");
    expect(overall([{ name: "a", state: "failure" }, { name: "b", state: "success" }])).toBe("failure");
  });

  it("check runs 和 commit statuses 合起来；没有检查时看有没有排队的工作流", async () => {
    const ci = githubCi({ fetch: vi.fn() });
    const ok = await ci.status(ctx(github({ runs: [run("test", "success")], statuses: [{ context: "外部构建", state: "success", target_url: "https://ci.example.org/1" }] })), { repo: "acme/app", sha });
    expect(ok).toMatchObject({ state: "success", url: `https://github.com/acme/app/commit/${sha}/checks` });
    expect(ok.checks.map((c) => c.name)).toEqual(["test", "外部构建"]);
    const waiting = await ci.status(ctx(github({ statuses: [{ context: "外部构建", state: "pending" }] })), { repo: "acme/app", sha });
    expect(waiting.state).toBe("pending");
    expect((await ci.status(ctx(github({ workflows: [{ id: 1, status: "queued", conclusion: null, html_url: "" }] })), { repo: "acme/app", sha })).state).toBe("pending");
    expect((await ci.status(ctx(github({})), { repo: "acme/app", sha })).state).toBe("none");
  });

  it("没有连接时报 CI_NOT_CONNECTED", async () => {
    await expect(githubCi({ fetch: vi.fn() }).status(ctx(null), { repo: "acme/app", sha })).rejects.toMatchObject({ code: "CI_NOT_CONNECTED" });
  });

  it("失败时取失败任务的日志：302 的地址用宿主的 fetch 取、不带令牌，去掉时间戳和颜色，签名不含运行号", async () => {
    const log = [
      "2026-11-29T01:00:00.0000000Z ##[group]Run npm ci",
      "2026-11-29T01:00:01.0000000Z added 300 packages",
      "2026-11-29T01:00:02.0000000Z ##[endgroup]",
      "2026-11-29T01:00:03.0000000Z ##[group]Run npm test",
      "2026-11-29T01:00:04.0000000Z \u001b[31mFAIL\u001b[0m test/refund.test.ts",
      "2026-11-29T01:00:05.0000000Z expected 3 to be 2",
      "2026-11-29T01:00:06.0000000Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    const hostFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return new Response(log);
    });
    const fake = github({
      runs: [run("test", "failure"), run("外部扫描", "failure", "scanner")],
      workflows: [{ id: 77, name: "CI", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/actions/runs/77" }],
      jobs: { 77: [{ id: 501, name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/actions/runs/77/job/501", steps: [{ name: "Set up job", number: 1, conclusion: "success" }, { name: "npm test", number: 4, conclusion: "failure" }] }] },
    });
    const s = await githubCi({ fetch: hostFetch as typeof fetch }).status(ctx(fake), { repo: "acme/app", sha });
    expect(s.state).toBe("failure");
    expect(hostFetch).toHaveBeenCalledWith("https://logs.example.org/job/501", expect.anything());
    expect(s.failure).toMatchObject({ cause: "code", signature: "CI/test/npm test|check:外部扫描" });
    expect(s.failure!.summary).toContain("失败的步骤：npm test");
    expect(s.failure!.summary).toContain("##[group]Run npm test");
    expect(s.failure!.summary).toContain("FAIL test/refund.test.ts");
    expect(s.failure!.summary).not.toContain("2026-11-29T");
    expect(s.failure!.summary).not.toContain("\u001b[");
    expect(s.failure!.summary).toContain("外部扫描");
  });

  it("日志很长时摘要截在上限内，失败附近和末尾都留", () => {
    const lines = [...Array.from({ length: 5000 }, (_, i) => `line ${i} ${"x".repeat(60)}`), "##[error]boom", ...Array.from({ length: 5000 }, (_, i) => `after ${i} ${"y".repeat(60)}`)];
    const out = logExcerpt(lines.join("\n"), 4000);
    expect(out.length).toBeLessThanOrEqual(4000);
    expect(out).toContain("##[error]boom");
    expect(out).toContain("after 4999");
    expect(SUMMARY_LIMIT).toBe(12000);
  });

  it("摘要不花在运行器自己的输出上：env 块收成一行，出错之后的收尾清理不要", () => {
    const step = ["##[group]Run make helper", "make helper", "shell: /usr/bin/bash -e {0}", "env:", ...Array.from({ length: 14 }, (_, i) => `  CACHE_DIR_${i}: /tmp/cache/${i}`), "##[endgroup]",
      "helper.cpp:12:5: error: ignoring return value of 'write'", "##[error]Process completed with exit code 1."];
    const post = ["Post job cleanup.", "[command]/usr/bin/git version", ...Array.from({ length: 40 }, (_, i) => `[command]/usr/bin/git config --local --unset-all key${i}`), "Cleaning up orphan processes"];
    const out = logExcerpt([...Array.from({ length: 300 }, (_, i) => `build ${i}`), ...step, ...post].join("\n"), 4000);
    expect(out).toContain("env: …（14 个变量）");
    expect(out).not.toContain("CACHE_DIR_3");
    expect(out).toContain("helper.cpp:12:5: error");
    expect(out).not.toMatch(/Post job cleanup|git config|orphan/);
    expect(cutLog([...step, ...post].join("\n"), 4000)).not.toMatch(/Post job cleanup|CACHE_DIR_3/);
    // A post step that failed is part of what went wrong: it stays.
    const failedPost = dropRunnerNoise([...step, "Post job cleanup.", "##[error]cache upload failed"]);
    expect(failedPost.at(-1)).toBe("##[error]cache upload failed");
    // No error at all (a log cut short): nothing is dropped from the end.
    expect(dropRunnerNoise(["a", "Post job cleanup.", "b"])).toEqual(["a", "Post job cleanup.", "b"]);
  });

  it("测试早早报了失败、步骤很久之后才结束时，摘录里有那条失败的测试", () => {
    const ok = (from: number, n: number) => Array.from({ length: n }, (_, i) => `ok ${from + i} - case ${from + i}`);
    const failed = ["# Subtest: saving is counted once", "not ok 98 - saving is counted once", "  ---", "  location: 'tests/browser/save.test.mjs:284:1'",
      "  error: |-", "    Expected values to be strictly equal:", "    0 !== 1", "  code: 'ERR_ASSERTION'", "  ..."];
    const log = ["##[group]Run node --test tests/browser/*.test.mjs", "##[endgroup]", ...ok(1, 97), ...failed, ...ok(99, 150),
      "# tests 248", "# pass 247", "# fail 1", "##[error]Process completed with exit code 1."].join("\n");
    for (const out of [logExcerpt(log, 4000), cutLog(log, 12000)]) {
      expect(out).toContain("not ok 98 - saving is counted once");
      expect(out).toContain("tests/browser/save.test.mjs:284:1");
      expect(out).toContain("0 !== 1");
      expect(out).toContain("# fail 1");
    }
    expect(logExcerpt(log, 4000).length).toBeLessThanOrEqual(4000);
    // A failure already inside the part around the error is not repeated.
    const near = ["##[group]Run tests", ...failed, "##[error]Process completed with exit code 1."].join("\n");
    expect(logExcerpt(near, 4000).match(/not ok 98/g)).toHaveLength(1);
  });

  it("运行器起不来、被取消、拉依赖的网络错误算 infra", async () => {
    const make = (conclusion: string, text: string) => github({
      runs: [run("build", "failure")],
      workflows: [{ id: 9, name: "CI", status: "completed", conclusion: "failure", html_url: "" }],
      jobs: { 9: [{ id: 90, name: "build", status: "completed", conclusion, steps: [{ name: "install", number: 2, conclusion: "failure" }] }] },
      logs: { 90: text },
    });
    const host = (text: string) => vi.fn(async () => new Response(text)) as unknown as typeof fetch;
    expect((await githubCi({ fetch: host("##[error]x") }).status(ctx(make("cancelled", "")), { repo: "acme/app", sha })).failure!.cause).toBe("infra");
    expect((await githubCi({ fetch: host("npm ERR! network request failed\n##[error]Process completed with exit code 1.") }).status(ctx(make("failure", "")), { repo: "acme/app", sha })).failure!.cause).toBe("infra");
    expect((await githubCi({ fetch: host("error TS2322\n##[error]Process completed with exit code 2.") }).status(ctx(make("failure", "")), { repo: "acme/app", sha })).failure!.cause).toBe("code");
  });
});
