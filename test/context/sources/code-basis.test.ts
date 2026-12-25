import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { indexBranch } from "../../../src/loops/coding/branch/worktree-index.ts";
import { one, run as sql } from "../../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../../src/core/spaces.ts";
import { patchState } from "../../../src/context/sources/code/code-baseline.ts";
import { refreshRepoSpaces } from "../../../src/context/sources/code/code-index.ts";
import { syncDirectorySpace } from "../../../src/context/sources/import.ts";
import { findSourceByUri } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

/** A commit date in a past year, so the expected text carries the year whenever the test runs. */
const AT = "2020-03-04T12:00:00Z";
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_AUTHOR_DATE: AT, GIT_COMMITTER_DATE: AT };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env });
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `omem-cb-${name}-`));

function remoteRepo() {
  const seed = tmp("seed");
  sh(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "refund.ts"), "export function refundPolicy() {\n  return 'main';\n}\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-q", "-m", "init");
  const bare = join(tmp("bare"), "shop.git");
  sh(seed, "clone", "-q", "--bare", seed, bare);
  const local = join(tmp("local"), "shop");
  sh(tmpdir(), "clone", "-q", bare, local);
  const other = join(tmp("other"), "shop");
  sh(tmpdir(), "clone", "-q", bare, other);
  return { local, other };
}

const ctx = (space: string, over: Partial<ToolContext> = {}): ToolContext => ({ userId: "owner", app, runId: null, spaceId: space, spaces: null, tools: null, actor: "agent", ...over });
const read = async (space: string, over: Partial<ToolContext> = {}) =>
  (await callTool(ctx(space, over), "read_source", { source: (await findSourceByUri(app, space, "refund.ts"))!.id })).text;
const queued = (space: string) => one(app.db, "select 1 from runs where kind = 'sync' and space_id = ? and status = 'queued'", space);

describe("the basis line of code results", async () => {
  const { local, other } = remoteRepo();
  await createSpace(app, { id: "shop", name: "商城", kind: "repo", rootPath: local });

  it("says latest when the index is the main branch just fetched", async () => {
    await syncDirectorySpace(app, "shop", undefined, "owner");
    await refreshRepoSpaces(app, { userId: "owner", spaces: ["shop"] });
    expect(await read("shop")).toMatch(/代码来自：基线 origin\/main 的提交 [0-9a-f]{8}（.+）；依据写法：回答末尾单独一行“依据：最新代码（2020-03-04）”，正文不写分支，提交号问到才给\n/);
    const found = await callTool(ctx("shop"), "search", { query: "refundPolicy", space: "shop" });
    expect(found.text).toMatch(/- shop：基线 origin\/main .+；依据写法：回答末尾单独一行“依据：最新代码（2020-03-04）”/);
    const sym = await callTool(ctx("shop"), "find_symbol", { name: "refundPolicy", space: "shop" });
    expect(sym.text).toContain("依据：最新代码（2020-03-04）”");
  });

  it("gives the date alone when the last fetch is more than a day old", async () => {
    const old = new Date(Date.now() - 2 * 86400_000);
    await patchState(app, "shop", { fetchedAt: old.toISOString() });
    const head = join(local, ".git", "FETCH_HEAD");
    writeFileSync(head, "", { flag: "a" });
    utimesSync(head, old, old);
    const text = await read("shop");
    expect(text).toContain("依据：2020-03-04 的代码”");
  });

  it("says so when the index is behind the fetched main branch, and syncs once for a conversation", async () => {
    writeFileSync(join(other, "refund.ts"), "export function refundPolicy() {\n  return 'next';\n}\n");
    sh(other, "commit", "-q", "-am", "next");
    sh(other, "push", "-q", "origin", "HEAD:main");
    sh(local, "fetch", "-q");
    // A run outside any conversation reads it without queueing a sync.
    expect(await read("shop")).toContain("依据：2020-03-04 的代码，还没更新到最新”");
    expect(await queued("shop")).toBeUndefined();
    const chat = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop", title: "问", input: { conversationId: "c-basis" } });
    await read("shop", { runId: chat.id });
    await read("shop", { runId: chat.id });
    expect((await one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'sync' and space_id = 'shop' and status = 'queued'"))!.n).toBe(1);
    // That sync failed: reading on does not queue another each time.
    await sql(app.db, "update runs set status = 'failed' where space_id = 'shop' and kind = 'sync'");
    await read("shop", { runId: chat.id });
    expect(await queued("shop")).toBeUndefined();
    await sql(app.db, "update runs set status = 'done' where space_id = 'shop'");
  });

  it("names the branch for a branch index and for a directory checked out on another branch", async () => {
    sh(local, "checkout", "-q", "-b", "feature/refund");
    writeFileSync(join(local, "refund.ts"), "export function refundPolicy() {\n  return 'branch';\n}\n");
    sh(local, "commit", "-q", "-am", "branch");
    const idx = await indexBranch(app, "shop", "feature/refund");
    expect(await read(idx.space)).toContain("依据：分支 feature/refund（2020-03-04）”，正文说明是这个分支的代码");

    await createSpace(app, { id: "dir", name: "目录", kind: "repo", rootPath: local });
    await updateSpace(app, "dir", { settings: { codeIndex: { mode: "directory" } } });
    await syncDirectorySpace(app, "dir", undefined, "owner");
    expect(await read("dir")).toContain("依据：分支 feature/refund（2020-03-04）”，正文说明是这个分支的代码");
  });

  it("gives none for a directory without Git", async () => {
    const dir = tmp("plain");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "refund.ts"), "export const a = 1;\n");
    await createSpace(app, { id: "plain", name: "无版本", kind: "repo", rootPath: dir });
    await syncDirectorySpace(app, "plain", undefined, "owner");
    expect((await getSpace(app, "plain")).settings.lastSync).toBeTruthy();
    const text = await read("plain");
    expect(text).toContain("代码来自：按目录索引");
    expect(text).not.toContain("依据写法");
  });
});
