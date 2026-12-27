import { afterAll, describe, expect, it } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { featuresOf } from "../../../../src/kernel/identity/features.ts";
import { setAppConfig } from "../../../../src/kernel/identity/login/apps.ts";
import { scopesToKeep } from "../../../../src/kernel/identity/connections/connections.ts";
import { beginLogin } from "../../../../src/kernel/identity/login/login.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { addWatch, listWatches, readerOf, removeWatch, syncWatches } from "../../../../src/kernel/modules/plugins/catalog/platforms.ts";
import { configureTarget, providerState, syncTarget } from "../../../../src/context/items/providers.ts";
import { loadPlugins } from "../../../../src/kernel/modules/plugins/registry.ts";
import { mailBody } from "../../../../plugins/google/server.ts";
import { htmlToMarkdown } from "../../../../src/context/sources/html.ts";
import { testApp } from "../../../helpers.ts";

/**
 * Platform packs (docs/v2/adapters/connectors.md): a platform's own features and scopes, readers that turn its
 * things into Markdown sources, and watches kept in sync from where they stopped.
 */
type Call = { url: string; method: string; body: string; headers: Headers };
const calls: Call[] = [];
let routes: [RegExp, (c: Call) => unknown][] = [];
setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
  const c = { url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "", headers: new Headers(init?.headers) };
  calls.push(c);
  const hit = routes.find(([re]) => re.test(c.url));
  if (!hit) return new Response(`no route ${c.url}`, { status: 404 });
  const v = hit[1](c);
  return v instanceof Response ? v : new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
}) as typeof fetch);

describe("platform packs", async () => {
  const app = await testApp();
  afterAll(() => setAuthFetchForTests(null));
  await loadPlugins(app);
  await createUser(app, { name: "小安", id: "ann" });
  const connect = (provider: string) => storeConnection(app, { userId: "ann", provider, accountId: "a", accountName: "小安", scopes: [], accessToken: `tok-${provider}`, expiresIn: 3600 });
  const ctx = async () => (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent", userId: "ann" })))!;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(await ctx(), name, args);
    if (r.isError) throw new Error(r.text);
    return r.text;
  };

  it("gives a platform its own features, each asking for its scopes", async () => {
    expect(featuresOf("connect-figma").map((f) => f.id)).toEqual(["design", "comments", "projects", "versions", "library", "variables", "dev", "comments-write", "dev-write"]);
    const asked = featuresOf("connect-figma").flatMap((f) => f.scopes);
    // `projects:read` is deprecated at Figma: an app made today cannot be given it, and asking for it fails the whole authorization.
    expect(asked).toContain("folders:read");
    expect(asked).not.toContain("projects:read");
    // Writing is only comments and dev resources, each its own feature (docs/v2/loops/ui-design.md §9.2); never variables.
    expect(asked.filter((s) => !s.endsWith(":read"))).toEqual(["file_comments:write", "file_dev_resources:write"]);
    // The owner is told which scopes to give the app on the platform's side.
    const fields = setAppConfig(app, "connect-figma", { clientId: "fid", clientSecret: "fsec" });
    expect(fields.find((f) => f.key === "scopes")?.help).toContain("file_content:read、file_metadata:read、file_comments:read、folders:read、file_versions:read");
    const url = new URL(await beginLogin(app, { provider: "connect-figma", purpose: "connect", redirectUri: "https://omem.test/cb", userId: "ann", scopes: ["file_content:read", "file_comments:read"] }));
    // Figma separates scopes with commas.
    expect(url.searchParams.get("scope")).toContain("file_content:read,file_comments:read");
  });

  it("asks again for what a connection already has when one more feature is turned on", async () => {
    await createUser(app, { name: "小林", id: "lin" });
    expect(await scopesToKeep(app, "lin", "connect-figma")).toEqual([]);
    // A new authorization takes the old one's place: without these the features already on would stop working.
    await storeConnection(app, { userId: "lin", provider: "connect-figma", accountId: "l", accountName: "小林", scopes: ["current_user:read", "file_content:read", "file_metadata:read", "projects:read"], accessToken: "tok", expiresIn: 3600 });
    // A scope no feature names any more is left behind.
    expect(await scopesToKeep(app, "lin", "connect-figma")).toEqual(["current_user:read", "file_content:read", "file_metadata:read"]);
    // Feishu's new token carries what was granted before.
    expect(await scopesToKeep(app, "lin", "lark")).toEqual([]);
  });

  it("reads a Figma file as pages, frames, their text and the comments on them", async () => {
    await connect("connect-figma");
    // More in figma-pages.test.ts: the file is read page by page, never whole.
    const home = { id: "1:0", name: "首页", type: "CANVAS", children: [{ id: "2:0", name: "申请退款", type: "FRAME", children: [{ id: "2:1", name: "按钮", type: "TEXT", characters: "提交申请" }, { id: "2:2", name: "隐藏", type: "TEXT", characters: "看不到", visible: false }, { id: "2:3", name: "主按钮", type: "COMPONENT", children: [] }] }] };
    routes = [
      [/api\.figma\.com\/v1\/files\/K1\/comments/, () => ({ comments: [{ id: "c1", message: "按钮再大一点", created_at: "2026-11-01T10:00:00Z", user: { handle: "小王" }, client_meta: { node_id: "2:1" } }, { id: "c2", parent_id: "c1", message: "好", created_at: "2026-11-01T11:00:00Z", user: { handle: "小安" } }] })],
      [/api\.figma\.com\/v1\/files\/K1\/nodes\?ids=1%3A0$/, () => ({ name: "退款流程", lastModified: "2026-11-02T00:00:00Z", nodes: { "1:0": { document: home } } })],
      [/api\.figma\.com\/v1\/files\/K1\?depth=1$/, () => ({ name: "退款流程", lastModified: "2026-11-02T00:00:00Z", document: { id: "0:0", name: "Document", type: "DOCUMENT", children: [{ ...home, children: undefined }] } })],
    ];
    const text = await tool("connect_read", { provider: "figma", kind: "file", id: "https://www.figma.com/design/K1/xxx", save: true });
    expect(calls.some((c) => /\/v1\/files\/K1$/.test(c.url))).toBe(false);
    expect(text).toContain("# 退款流程");
    expect(text).toContain("## 首页");
    expect(text).toContain("### 申请退款");
    expect(text).toContain("- 提交申请");
    expect(text).not.toContain("看不到");
    expect(text).toContain("组件：主按钮");
    expect(text).toContain("小王 · 2026-11-01 10:00：按钮再大一点（在“首页 · 申请退款”）");
    expect(text).toContain("  - 小安");
    expect(await one<{ uri: string }>(app.db, "select uri from sources where uri = ?", "figma:file/K1")).toBeTruthy();
  });

  it("imports GitHub issues in pages under one connected account, skips PRs, and resumes incrementally", async () => {
    await connect("connect-github");
    const issue = { number: 1, title: "修订文案", state: "open", html_url: "https://github.com/acme/docs/issues/1", updated_at: "2026-11-01T01:00:00Z" };
    const since: (string | null)[] = [];
    routes = [[/repos\/acme\/docs\/issues\?/, c => {
      const q = new URL(c.url).searchParams;
      since.push(q.get("since"));
      if (q.get("page") === "1") return new Response(JSON.stringify([{ ...issue, pull_request: {} }]), { headers: { link: '<next>; rel="next"' } });
      return [issue];
    }]];
    const config = { provider: "github:issues", target: "acme/docs", spaceId: "personal-ann" };
    const t = await configureTarget(app, "ann", config);
    await syncTarget(app, "ann", t.id);
    const links = await all<{ item_id: string }>(app.db, "select item_id from external_item_links");
    expect(links).toHaveLength(1);
    expect((await providerState(app, "ann", links[0].item_id))?.external.key).toBe("acme/docs#1");
    await syncTarget(app, "ann", t.id);
    expect(since).toEqual([null, null, expect.any(String), expect.any(String)]);
    await expect(() => configureTarget(app, "ann", { ...config, mode: "direct" })).rejects.toThrow("只支持导入");
    await storeConnection(app, { userId: "ann", provider: "connect-github", accountId: "b", accountName: "乙", scopes: [], accessToken: "other", expiresIn: 3600 });
    await expect(syncTarget(app, "ann", t.id)).rejects.toThrow("连接账号已变化");
    expect(since).toHaveLength(4);
  });

  it("keeps a watched GitHub repository in sync from where it stopped", async () => {
    await connect("connect-github");
    // Inside the first sync's window (the last 30 days) whatever day the test runs.
    const updated = new Date(Date.now() - 86400_000).toISOString();
    routes = [
      [/\/repos\/acme\/app\/issues\?/, (c) => (new URL(c.url).searchParams.get("since")! < updated ? [{ number: 7, updated_at: updated }] : [])],
      [/\/repos\/acme\/app\/issues\/7\/comments/, () => [{ user: { login: "wang" }, body: "复现了", created_at: "2026-11-01T01:00:00Z" }]],
      [/\/repos\/acme\/app\/issues\/7$/, () => ({ number: 7, title: "退款超时", body: "偶发超时", state: "open", html_url: "https://github.com/acme/app/issues/7", user: { login: "ann" }, labels: [{ name: "bug" }], created_at: "2026-10-30T00:00:00Z", updated_at: updated, closed_at: null })],
    ];
    expect(await tool("connect_watch", { provider: "github", kind: "repo", target: "acme/app", title: "主仓库" })).toMatch(/已盯着/);
    await syncWatches(app, { force: true });
    const src = () => one<{ text: string }>(app.db, "select text from sources where uri = ?", "github:issue/acme/app#7");
    expect((await src())?.text).toContain("## 讨论\n\n### wang");
    const w = (await listWatches(app, "ann"))[0];
    expect(w.lastError).toBeNull();
    expect((await one<{ cursor: string }>(app.db, "select cursor from platform_watches where id = ?", w.id))?.cursor).toBe(updated);
    // Nothing new: the issue is not read again.
    const reads = calls.filter((c) => /issues\/7$/.test(c.url)).length;
    await syncWatches(app, { force: true });
    expect(calls.filter((c) => /issues\/7$/.test(c.url)).length).toBe(reads);
    expect(await tool("connect_list", { query: "github" })).toContain("正在盯着");
  });

  it("refuses to watch into a space the person cannot write", async () => {
    await expect(tool("connect_watch", { provider: "github", kind: "repo", target: "acme/app", space: "personal" })).rejects.toThrow(/无权|不能/);
    expect(await all(app.db, "select * from platform_watches where space_id = 'personal'")).toHaveLength(0);
  });

  it("同一个云盘订阅改名保留进度，换空间从头读，旧材料不动", async () => {
    await connect("connect-google-drive");
    const watch = { provider: "connect-google-drive", kind: "folder", target: "notes", spaceId: "personal-ann" };
    const doc = { id: "report", name: "记录", modifiedTime: "2026-11-01T00:00:00Z", mimeType: "text/plain" };
    routes = [
      [/drive\/v3\/files\?/, () => ({ files: [doc] })],
      [/drive\/v3\/files\/report\?alt=media/, () => new Response("项目 A 交付记录")],
      [/drive\/v3\/files\/report\?/, () => doc],
    ];
    const { id } = await addWatch(app, "ann", watch);
    expect(await syncWatches(app, { id })).toMatchObject({ saved: 1, failed: 0 });
    expect((await addWatch(app, "ann", { ...watch, title: "交付记录" })).lastRunAt).toBeTruthy();
    calls.length = 0;
    expect(await syncWatches(app, { id })).toMatchObject({ saved: 0, failed: 0 });
    expect(calls).toHaveLength(1);
    await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
    await addMember(app, "project", "ann", "editor");
    expect(await addWatch(app, "ann", { ...watch, spaceId: "project" })).toMatchObject({ id, lastRunAt: null, lastError: null });
    expect(await syncWatches(app, { id })).toMatchObject({ saved: 1, failed: 0 });
    expect(await all(app.db, "select space_id from sources where uri = ? order by space_id", "google-drive:file/report"))
      .toEqual([{ space_id: "personal-ann" }, { space_id: "project" }]);
  });

  it("云盘里同一时刻更新的文件超过 50 份，下一轮即使换序也不会漏读或重读", async () => {
    await connect("connect-google-drive");
    const watch = await addWatch(app, "ann", { provider: "connect-google-drive", kind: "folder", target: "reports", spaceId: "personal-ann" });
    const docs = Array.from({ length: 105 }, (_, index) => ({
      id: "doc" + index, modifiedTime: index < 3 ? "2026-11-01T00:00:00Z" : "2026-11-02T00:00:00Z",
    }));
    const seen: string[] = [];
    routes = [
      [/drive\/v3\/files\?/, () => ({ files: docs })],
      [/drive\/v3\/files\/doc/, c => {
        const id = new URL(c.url).pathname.split("/").at(-1)!;
        seen.push(id);
        return { id, mimeType: "image/png" };
      }],
    ];
    const sync = async () => expect((await syncWatches(app, { id: watch.id })).failed).toBe(0);
    await sync();
    expect(seen).toHaveLength(50);
    docs.reverse();
    await sync();
    expect(seen).toHaveLength(100);
    await sync();
    await sync();
    expect(seen.sort()).toEqual(docs.map(doc => doc.id).sort());
  });

  it("平台返回期间订阅换空间或取消，旧请求不能再处理内容或写回进度", async () => {
    await connect("connect-google-drive");
    const watch = { provider: "connect-google-drive", kind: "folder", target: "archive", spaceId: "personal-ann" };
    const { id } = await addWatch(app, "ann", watch);
    await createSpace(app, { id: "other", name: "其他项目", kind: "project" });
    await addMember(app, "other", "ann", "editor");
    const reader = readerOf(watch.provider, watch.kind), changes = reader.changes!;
    try {
      for (const move of ["other", watch.spaceId, null]) {
        let release!: () => void;
        const waiting = new Promise<void>(started => {
          reader.changes = async () => {
            await new Promise<void>(resume => { release = resume; started(); });
            if (move === watch.spaceId) throw new Error("旧空间的同步失败");
            return { items: [{ kind: "file", id: "late" }], cursor: "old" };
          };
        });
        calls.length = 0;
        routes = [[/drive\/v3\/files\/late/, () => ({ id: "late", mimeType: "image/png" })]];
        const sync = syncWatches(app, { id });
        await waiting;
        try {
          if (move) await addWatch(app, "ann", { ...watch, spaceId: move });
          else await removeWatch(app, "ann", id);
        } finally { release(); }
        expect(await sync).toMatchObject({ saved: 0, failed: 0 });
        expect(calls).toHaveLength(0);
        if (move) expect(await one(app.db, "select cursor, last_run_at, last_error from platform_watches where id = ?", id))
          .toEqual({ cursor: null, last_run_at: null, last_error: null });
      }
    } finally { reader.changes = changes; }
  });

  it("云盘文件读取过程中取消订阅，迟到的正文不入库", async () => {
    const provider = "connect-google-drive";
    await connect(provider);
    const { id } = await addWatch(app, "ann", { provider, kind: "file", target: "late", spaceId: "personal-ann" });
    const file = readerOf(provider, "file"), read = file.read;
    let release!: () => void;
    const waiting = new Promise<void>(started => {
      file.read = async () => {
        await new Promise<void>(resume => { release = resume; started(); });
        return { title: "记录", text: "取消后的材料" };
      };
    });
    try {
      const sync = syncWatches(app, { id });
      await waiting;
      try { await removeWatch(app, "ann", id); }
      finally { release(); }
      expect(await sync).toMatchObject({ saved: 0, failed: 0 });
      expect(await all(app.db, "select id from sources where uri = ?", "google-drive:file/late")).toHaveLength(0);
    } finally { file.read = read; }
  });

  it("turns mail bodies and HTML into Markdown", () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    expect(mailBody({ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64("<p>你好</p>") } }, { mimeType: "text/plain", body: { data: b64("你好\n") } }] }, htmlToMarkdown)).toBe("你好");
    expect(htmlToMarkdown('<h2>标题</h2><p>见 <a href="https://x.test">文档</a></p><ul><li>一</li><li>二</li></ul><table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>')).toBe("## 标题\n\n见 [文档](https://x.test)\n\n- 一\n- 二\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
  });
});
