import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import "../../../src/kernel/agent/jobs.ts";
import { createPreviewKey, issueTicket } from "../../../src/kernel/preview/preview-access.ts";
import { startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { locate, lostPoint, overlayScript, selectorFor, stableClass, textStart, type ElLike } from "../../../src/loops/uidesign/comment-overlay.ts";
import {
  addComment, getComment, handOffComments, larkReplyComment, listComments, noteVersionMessage, previewOfUrl, sceneFromPath,
  setCommentNoticeWindowForTests, settleCommentBatch, versionOfLarkMessage, updateComment, protoSceneOf, versionScenes,
} from "../../../src/loops/uidesign/comments.ts";
import { registerUiDesignCommentRoutes } from "../../../src/loops/uidesign/http/comments.ts";
import { overlayTag } from "../../../src/loops/uidesign/comments-preview.ts";
import { setLintSpecForTests } from "../../../src/loops/uidesign/lint.ts";
import { getProto, protoVersions, setProtoWaitForTests, startProto } from "../../../src/loops/uidesign/protos/index.ts";
import { sceneAddress } from "../../../src/loops/uidesign/protos/repo-proto.ts";
import { rested, testApp } from "../../helpers.ts";

// ---- the overlay's pure parts ---------------------------------------------------------------------

/** A tiny element tree for the selector code: tag, id, classes, attributes, parent and children. */
function tree(spec: unknown, parent: ElLike | null = null): ElLike {
  const [tag, attrs, kids] = spec as [string, Record<string, string>, unknown[]?];
  const node: ElLike & { children: ElLike[]; text: string } = {
    tagName: tag.toUpperCase(), id: attrs.id ?? "", className: attrs.class ?? "", parentElement: parent, children: [], text: attrs.text ?? "",
    getAttribute: (n: string) => (n === "id" ? attrs.id ?? null : n === "class" ? attrs.class ?? null : attrs[n] ?? null),
  };
  for (const k of kids ?? []) node.children.push(tree(k, node));
  return node;
}
const all = (n: ElLike): ElLike[] => [n, ...Array.from(n.children ?? []).flatMap(all)];
/** Matches the selectors selectorFor writes (`#id`, `[attr="v"]`, `tag.cls:nth-of-type(n)` joined by `>`). */
function matcher(rootNode: ElLike) {
  const one = (el: ElLike, part: string): boolean => {
    if (part.startsWith("#")) return el.id === part.slice(1);
    const attr = /^\[([\w-]+)="(.*)"\]$/.exec(part);
    if (attr) return el.getAttribute(attr[1]) === attr[2];
    const m = /^([a-z0-9]+)((?:\.[\w-]+)*)(?::nth-of-type\((\d+)\))?$/.exec(part)!;
    if (el.tagName.toLowerCase() !== m[1]) return false;
    const cls = String(el.className).split(/\s+/);
    if (m[2] && !m[2].slice(1).split(".").every((c) => cls.includes(c))) return false;
    if (m[3]) {
      const same = Array.from(el.parentElement?.children ?? []).filter((s) => s.tagName === el.tagName);
      if (same.indexOf(el) + 1 !== Number(m[3])) return false;
    }
    return true;
  };
  const matches = (el: ElLike, parts: string[]): boolean => {
    if (!one(el, parts[parts.length - 1])) return false;
    if (parts.length === 1) return true;
    return !!el.parentElement && matches(el.parentElement, parts.slice(0, -1));
  };
  return (sel: string) => all(rootNode).filter((el) => matches(el, sel.split(/\s*>\s*/)));
}

describe("批注浮层的纯函数", () => {
  const page = tree(["html", {}, [["body", {}, [
    ["main", { id: "app" }, [
      ["section", { class: "refund-card css-1x2y3z" }, [
        ["button", { class: "btn btn-primary", text: "撤回申请" }],
        ["button", { class: "btn", text: "取消" }],
      ]],
      ["section", { class: "refund-card" }, [["button", { "data-testid": "withdraw", text: "撤回" }], ["p", { id: "r123456", text: "退款说明" }]]],
    ]],
  ]]]]);
  const find = matcher(page);
  const unique = (s: string) => find(s).length === 1;
  const [main] = find("#app");
  const [first, second] = Array.from(main.children!);

  it("稳定的类名：人写的留下，构建生成的去掉", () => {
    expect(stableClass("refund-card")).toBe(true);
    expect(stableClass("btn-primary")).toBe(true);
    expect(stableClass("css-1x2y3z")).toBe(false);
    expect(stableClass("Button_root__a1B2c")).toBe(false);
    expect(stableClass("item123")).toBe(false);
  });

  it("选择器优先 id 和 data-testid，退到带 nth-of-type 的路径", () => {
    expect(selectorFor(main, unique)).toBe("#app");
    expect(selectorFor(second.children![0], unique)).toBe('[data-testid="withdraw"]');
    // An id that looks generated is not used; the path stops as soon as it is unique, hashed classes left out.
    expect(selectorFor(second.children![1], unique)).toBe("section.refund-card:nth-of-type(2) > p");
    const sel = selectorFor(first.children![1], unique);
    expect(sel).toBe("section.refund-card:nth-of-type(1) > button.btn:nth-of-type(2)");
    expect(find(sel)).toEqual([first.children![1]]);
    // Not unique below it: up to the nearest id.
    const deep = tree(["body", {}, [["div", { id: "app" }, [["ul", {}, [["li", { text: "甲" }], ["li", { text: "乙" }]]]]], ["div", {}, [["ul", {}, [["li", {}], ["li", {}]]]]]]]);
    const deepFind = matcher(deep);
    const [li2] = deepFind("#app").flatMap((d) => Array.from(d.children![0].children!)).slice(1);
    expect(selectorFor(li2, (s) => deepFind(s).length === 1)).toBe("#app > ul > li:nth-of-type(2)");
  });

  it("找不到元素时：文字对不上换着找，都找不到放在记录的位置", () => {
    const textOf = (e: ElLike) => (e as unknown as { text: string }).text;
    const btn = first.children![0];
    expect(locate({ selector: selectorFor(btn, unique), text: "撤回申请" }, find, textOf)).toBe(btn);
    // The page changed: the selector now hits another element, whose text is not the one recorded; the same text elsewhere is found.
    expect(locate({ selector: "#app > section.refund-card:nth-of-type(1) > button.btn:nth-of-type(2)", text: "撤回申请" }, find, textOf)).toBe(btn);
    expect(locate({ selector: "#gone > button", text: "不存在的文字" }, find, textOf)).toBeNull();
    expect(lostPoint({ rect: { x: 1000, y: 300, w: 200, h: 40 }, viewport: { w: 1440, h: 900 } }, 390)).toEqual({ x: 325, y: 300 });
    expect(lostPoint({ rect: { x: 10, y: 0, w: 20, h: 10 } }, 1440)).toEqual({ x: 30, y: 12 });
    expect(lostPoint(null, 1440)).toBeNull();
    expect(textStart("  撤回\n  申请  ")).toBe("撤回 申请");
  });

  it("脚本是一段能编译的 JavaScript，不引第三方，几十 KB 以内", () => {
    const js = overlayScript("/pv/pvabc/__omem/");
    expect(() => new Function(js)).not.toThrow();
    expect(js.length).toBeLessThan(60_000);
    expect(js).not.toMatch(/\brequire\(|\bimport\s/);
    expect(js).toContain('"/pv/pvabc/__omem/"');
  });

  it("从地址认场景和预览", () => {
    expect(sceneFromPath("/refund/1?__mock=preset:pending", "__mock=preset:{scene}")).toBe("pending");
    expect(sceneFromPath("/refund/1?a=1&__mock=preset:%E5%A4%B1%E8%B4%A5", "__mock=preset:{scene}")).toBe("失败");
    expect(sceneFromPath("/refund/1", "__mock=preset:{scene}")).toBeNull();
    expect(sceneFromPath("/scene/empty/refund/1", "/scene/{scene}")).toBe("empty");
    expect(sceneFromPath("/refund/1?scene=a", undefined)).toBeNull();
    expect(previewOfUrl("http://pv.example.test:4320/pv/pv12ab/refund/1?x=1#top")).toEqual({ preview: "pv12ab", path: "/refund/1?x=1" });
    expect(previewOfUrl("http://pv.example.test/pv/pv12ab/~5174/a")).toEqual({ preview: "pv12ab", path: "/a" });
    expect(previewOfUrl("http://shop.example.test/refund/1")).toBeNull();
  });
});

// ---- the prototype, its preview, and the comments ----------------------------------------------------

const freePort = () =>
  new Promise<number>((ok, fail) => {
    const s = createServer();
    s.once("error", fail).listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
const gitIn = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const script = (steps: unknown[]) => `PROTO_SCRIPT:${Buffer.from(JSON.stringify(steps)).toString("base64")}`;

const app = await testApp();
let server: Awaited<ReturnType<typeof startServer>>;
let pv = "";
const node = process.execPath;

beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-proto" } })];
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  const port = await freePort();
  app.config.preview = { ...app.config.preview, port };
  pv = `http://127.0.0.1:${port}`;
  const repoDir = mkdtempSync(join(tmpdir(), "omem-comments-repo-"));
  writeFileSync(join(repoDir, "server.mjs"), `
    import { createServer } from "node:http";
    const base = process.argv[2] || "/";
    createServer((req, res) => {
      const path = req.url.split("?")[0];
      if (!path.startsWith(base)) return void (res.writeHead(404), res.end("no"));
      if (path.endsWith("/__omem/comments.js")) return void (res.writeHead(200), res.end("dev server"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>退款</title></head><body>" + req.url + "</body></html>");
    }).listen(0, "127.0.0.1", () => console.log("dev server under " + base));
  `);
  writeFileSync(join(repoDir, "README.md"), "示例商城\n");
  gitIn(repoDir, "init", "-q", "-b", "main");
  gitIn(repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A");
  gitIn(repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
  const command = process.platform === "win32" ? `"${node}" server.mjs %OMEM_PREVIEW_BASE%` : `"${node}" server.mjs "$OMEM_PREVIEW_BASE"`;
  await updateSpace(app, "shop-web", { settings: { previewCommands: `原型: ${command}`, setupCommand: "none", uidesign: { repoProto: { command: "原型", sceneParam: "__mock=preset:{scene}", paths: ["src/**"] } } } });
  setLintSpecForTests(() => null);
  setProtoWaitForTests(60_000);
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "shop", "lin", "editor");
  await addMember(app, "shop-web", "lin", "editor");
  await createUser(app, { id: "wang", name: "小王" });
  await loadPlugins(app, undefined, (m) => m.id === "uidesign");
  server = await startServer(app, { port: 0, quiet: true });
  await startWorker(app);
}, 60_000);
afterAll(async () => {
  stopWorker();
  await releaseAll();
  setLintSpecForTests(null);
  setProtoWaitForTests(null);
  await server?.close();
});

const done = async (runId: string) => {
  const r = await waitForRun(app, runId);
  expect(r.status, String(r.error ?? "")).toBe("done");
  return JSON.parse(String(r.output.answer)) as { results: { tool: string; isError: boolean; text: string }[] };
};
const scenes = [{ name: "pending", title: "审核中", path: "/refund/1" }, { name: "failed", title: "撤回失败", path: "/refund/1" }];

describe("原型的新批注提醒", () => {
  const windowMs = 2_000;
  const proto = "udp-refund";
  const at = "2026-01-01T00:00:00Z";
  let store: Awaited<ReturnType<typeof testApp>>;
  let threadId: string;

  beforeEach(async () => {
    store = await testApp();
    await createSpace(store, { id: "shop", name: "示例商城" });
    await createUser(store, { id: "lin", name: "小林" });
    await addMember(store, "shop", "lin", "editor");
    threadId = (await createThread(store, { spaceId: "shop", channel: "web", userId: "owner" })).id;
    await run(store.db, `insert into uidesign_protos(id, space_id, repo_space_id, title, request, created_by, conversation_id, carrier, branch, status, version, preview_id, created_at, updated_at)
      values(?, 'shop', 'shop', '退款撤回', '退款详情页加撤回', 'owner', ?, 'repo', 'proto/refund', 'review', 1, 'pv-refund', ?, ?)`, proto, threadId, at, at);
    await run(store.db, `insert into uidesign_proto_versions(id, proto_id, seq, commit_sha, note, scenes, checks, files, created_at, updated_at)
      values('udv-refund', ?, 1, 'example', '第一版', ?, '{}', '[]', ?, ?)`, proto, JSON.stringify(scenes), at, at);
    setCommentNoticeWindowForTests(windowMs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    store?.db.close();
    vi.useRealTimers();
    setCommentNoticeWindowForTests(null);
  });

  const messages = async () => (await threadMessages(store, threadId)).map((m) => m.text);
  const tick = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await vi.dynamicImportSettled();
    await rested();
  };

  it("长列表先按状态和场景筛选，已处理的旧批注不挡住最新一条", async () => {
    const rows = Array.from({ length: 300 }, (_, i) => i + 1);
    await run(store.db, `insert into uidesign_comments(id, proto_id, space_id, seq, version, body, author_name, source, status, created_at, updated_at)
      values ${rows.map(() => "(?, ?, 'shop', ?, 1, '已改', '小林', 'web', 'done', ?, ?)").join(",")}`,
      ...rows.flatMap((seq) => [`udc-${seq}`, proto, seq, at, at]));
    const by = { userId: "owner" };
    const latest = await addComment(store, by, proto, { body: "补一个空态", source: "web", scene: "empty" });
    expect((await listComments(store, by, proto, { status: "open" })).map(c => c.id)).toEqual([latest.id]);
    expect((await listComments(store, by, proto, { version: 1, scene: "empty" })).map(c => c.id)).toEqual([latest.id]);
    expect((await listComments(store, by, proto)).at(-1)?.id).toBe(latest.id);
    const protos = await import("../../../src/loops/uidesign/protos/index.ts");
    const queue = vi.spyOn(protos, "continueProto").mockResolvedValue({ proto: await getProto(store, proto), runId: "r-test-batch" });
    try {
      expect((await handOffComments(store, "owner", proto)).comments.map(c => c.id)).toEqual([latest.id]);
    } finally {
      queue.mockRestore();
    }
  });

  it("批注修改被拒时，保留原来的正文和状态", async () => {
    const by = { keyId: "key-refund", name: "小周" };
    const c = await addComment(store, by, proto, { body: "颜色淡一点", preview: "pv-refund", source: "preview" });
    await expect(updateComment(store, by, c.id, { body: "字号大一点", status: "dropped" }, "pv-refund")).rejects.toThrow(/不能改状态/);
    expect(await getComment(store, c.id)).toMatchObject({ body: "颜色淡一点", status: "open" });
    await expect(updateComment(store, { userId: "owner" }, c.id, { status: "done" }, "pv-other")).rejects.toThrow(/没有这个原型/);
    expect((await getComment(store, c.id)).status).toBe("open");
  });

  it("独立页面按自己的状态参数切换和定位，场景链接保留原查询和片段", async () => {
    await createSpace(store, { id: "play", name: "原型工作区", kind: "repo" });
    await updateSpace(store, "shop", { settings: { uidesign: { playground: { space: "play", stateParam: "mode" } } } });
    const p = { ...await getProto(store, proto), carrier: "page" as const, repoSpaceId: "play" };
    const path = "/refund/1?back=/orders?tab=all#title";
    const address = sceneAddress("/", path, "pending", "mode={scene}");
    expect.soft(address).toBe("/refund/1?back=/orders?tab=all&mode=pending#title");
    expect.soft(sceneFromPath("/refund/1?back=/orders?tab=all&mode=pending#title", "mode={scene}")).toBe("pending");
    expect.soft(await protoSceneOf(store, p, "/refund/1?mode=pending")).toBe("pending");
    expect((await versionScenes(store, p, "/"))[0].scenes[1].href).toBe("/refund/1?mode=failed");
  });

  it("超过五百版后，批注和版本列表仍能打开最新版", async () => {
    const later = Array.from({ length: 500 }, (_, i) => i + 2);
    await run(store.db, `insert into uidesign_proto_versions(id, proto_id, seq, commit_sha, note, scenes, checks, files, created_at, updated_at)
      values ${later.map(() => "(?, ?, ?, 'example', '改了间距', '[]', '{}', '[]', ?, ?)").join(",")}`,
      ...later.flatMap((seq) => [`udv-${seq}`, proto, seq, at, at]));
    await run(store.db, "update uidesign_protos set version = 501 where id = ?", proto);
    const versions = await protoVersions(store, proto);
    expect(versions).toHaveLength(500);
    expect(versions.at(-1)?.seq).toBe(501);
    const menu = await versionScenes(store, await getProto(store, proto), "/");
    expect(menu.map((v) => v.seq)).toEqual(later.slice(-20));
  });

  it("窗口结束后在发起会话发一条，摘要最多一百字，待改取发送时的总数", async () => {
    await addComment(store, { userId: "owner" }, proto, { body: "已有一条", source: "web" });
    const body = "撤回按钮往上挪。".repeat(20);
    await addComment(store, { userId: "lin" }, proto, { body, scene: "pending", source: "preview" });
    await tick(windowMs - 1);
    expect(await messages()).toEqual([]);
    await tick(1);
    expect(await messages()).toHaveLength(1);
    expect((await messages())[0]).toContain("小林提了 1 条批注");
    expect((await messages())[0]).toContain(`小林 · 第 1 版 · 场景 审核中（pending）：“${body.slice(0, 99)}…”`);
    expect((await messages())[0]).toContain("现在有 2 条批注待改。可以在这里说“按批注改”。");
  });

  it("不同来源的三条合成一条，按作者去重，窗口从第一条开始", async () => {
    await addComment(store, { userId: "lin" }, proto, { body: "撤回按钮往上挪", source: "web" });
    await tick(windowMs / 2);
    await addComment(store, { userId: "lin" }, proto, { body: "按钮之间留点空", source: "extension" });
    await addComment(store, { larkName: "小周" }, proto, { body: "提示文案再短一点", source: "lark" });
    expect(await messages()).toEqual([]);
    await tick(windowMs / 2);
    expect(await messages()).toHaveLength(1);
    expect((await messages())[0]).toContain("小林等 2 人提了 3 条批注");
    expect((await messages())[0].match(/^- /gm)).toHaveLength(3);
    expect((await messages())[0]).toContain("未指定场景");
    expect((await messages())[0]).toContain("现在有 3 条批注待改");
    await tick(windowMs);
    expect(await messages()).toHaveLength(1);
  });

  it("发起人自己提的不提醒", async () => {
    await addComment(store, { userId: "owner" }, proto, { body: "留白多一点", source: "web" });
    await tick(windowMs);
    expect(await messages()).toEqual([]);
  });

  it("处理者在改时不提醒，交新版时只把批次外待改数并进版本消息", async () => {
    const first = await addComment(store, { userId: "lin" }, proto, { body: "先改按钮", source: "web" });
    // Link a running turn without launching an Agent or a preview for this test.
    await run(store.db, "insert into runs(id, kind, status, created_at) values('r-refund', 'agent', 'running', ?)", at);
    await run(store.db, "update uidesign_protos set run_id = 'r-refund' where id = ?", proto);
    await run(store.db, "update uidesign_comments set status = 'doing', batch_run = 'r-refund' where id = ?", first.id);
    await addComment(store, { userId: "lin" }, proto, { body: "再改标题", source: "web" });
    await tick(windowMs);
    expect(await messages()).toEqual([]);
    await run(store.db, "update uidesign_protos set version = 2 where id = ?", proto);
    expect(await settleCommentBatch(store, proto, "r-refund", 2)).toContain("本轮批次之外还有 1 条批注待改");
    await run(store.db, "update runs set status = 'done' where id = 'r-refund'");
    await tick(windowMs * 2);
    expect(await messages()).toEqual([]);
  });

  it("钥匙访客显示自己填写的名字，超过三条只列前三条摘要", async () => {
    await addComment(store, { keyId: "key-refund", name: "小周" }, proto, { body: "颜色淡一点", preview: "pv-refund", source: "preview" });
    for (const body of ["再看标题", "补一个空态", "第四条不列摘要"]) {
      await addComment(store, { userId: "lin" }, proto, { body, source: "web" });
    }
    await tick(windowMs);
    expect(await messages()).toHaveLength(1);
    expect((await messages())[0]).toContain("小周（访客）等 2 人提了 4 条批注");
    expect((await messages())[0]).toContain("小周（访客） · 第 1 版 · 未指定场景：“颜色淡一点”");
    expect((await messages())[0].match(/^- /gm)).toHaveLength(3);
    expect((await messages())[0]).not.toContain("第四条不列摘要");
  });
});

describe("原型的批注", () => {
  let protoId = "";
  let previewId = "";
  let conv = "";

  it("第一版，预览页插批注脚本；登录的人和钥匙访客在预览页上看、提、改", async () => {
    conv = (await createThread(app, { spaceId: "shop", channel: "web", userId: "owner" })).id;
    const { proto, runId } = await startProto(app, { userId: "owner", repoSpace: "shop-web", title: "退款撤回", conversationId: conv,
      brief: `退款详情页加撤回。${script([{ write: "src/refund.css", text: ".a{}\n" }, { call: "uidesign_proto_snapshot", args: { note: "第一版", scenes } }])}` });
    const first = await done(runId);
    expect(first.results[0].isError, first.results[0].text).toBe(false);
    protoId = proto.id;
    previewId = (await getProto(app, proto.id)).previewId!;
    expect(previewId).toBeTruthy();
    // The version's message says where people comment.
    expect((await threadMessages(app, conv, { limit: 20 })).map((m) => m.text).join("\n")).toContain("点页面右下角的“批注”");

    // Only a prototype's preview gets the script; its own answers do not.
    expect(await overlayTag(app, previewId, "/refund/1")).toBe(`<script src="/pv/${previewId}/__omem/comments.js" defer data-omem-comments></script>`);
    expect(await overlayTag(app, previewId, "/__omem/comments.js")).toBeNull();
    expect(await overlayTag(app, "pvnotaproto", "/")).toBeNull();

    // A member opens it with a ticket: the page carries the script, and the script comes from omem, not the dev server.
    const cookieOf = async (url: string) => (await fetch(url, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
    const lin = await cookieOf(`${pv}/pv/${previewId}/refund/1?__mock=preset:pending&t=${await issueTicket(app, previewId, "lin")}`);
    const page = await (await fetch(`${pv}/pv/${previewId}/refund/1?__mock=preset:pending`, { headers: { cookie: lin, accept: "text/html" } })).text();
    expect(page).toContain(`<script src="/pv/${previewId}/__omem/comments.js" defer data-omem-comments></script>`);
    const js = await fetch(`${pv}/pv/${previewId}/__omem/comments.js`, { headers: { cookie: lin } });
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toContain("omem-comments");

    const apiAs = (cookie: string, path: string, body?: unknown, h: Record<string, string> = {}) => fetch(`${pv}/pv/${previewId}/__omem/${path}`, {
      method: body ? "POST" : "GET", headers: { cookie, "x-omem-comments": "1", referer: `${pv}/pv/${previewId}/refund/1`, ...(body ? { "content-type": "application/json" } : {}), ...h }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    // Without the overlay's header, or from another preview's page: refused.
    expect((await fetch(`${pv}/pv/${previewId}/__omem/api/state`, { headers: { cookie: lin } })).status).toBe(403);
    expect((await apiAs(lin, "api/state", undefined, { referer: `${pv}/pv/pvother/x` })).status).toBe(403);

    const state = await (await apiAs(lin, `api/state?at=${encodeURIComponent("/refund/1?__mock=preset:pending")}`)).json();
    expect(state).toMatchObject({ proto: { id: protoId, version: 1 }, version: 1, scene: "pending", viewer: { kind: "user", name: "小林" }, comments: [] });
    expect(state.versions[0].scenes[1]).toMatchObject({ name: "failed", href: `/pv/${previewId}/refund/1?__mock=preset:failed` });

    const c1 = await (await apiAs(lin, "api/comments", { body: "撤回按钮太靠下", at: "/refund/1?__mock=preset:pending", selector: "#app > button", anchor: { text: "撤回", rect: { x: 10, y: 20, w: 80, h: 30 }, viewport: { w: 1440, h: 900 } } })).json();
    expect(c1).toMatchObject({ seq: 1, version: 1, scene: "pending", selector: "#app > button", source: "preview", status: "open", author: { userId: "lin", name: "小林" }, mine: true, canManage: true });

    // A key link's holder: reads, gives a name the first time, may not close anyone's, may rewrite their own.
    const key = await createPreviewKey(app, previewId, "owner", { label: "给设计看" });
    const guest = await cookieOf(`${pv}/pv/${previewId}/?k=${key.key}`);
    expect((await (await apiAs(guest, "api/state")).json()).viewer).toEqual({ kind: "guest", name: null });
    const noName = await apiAs(guest, "api/comments", { body: "颜色淡一点" });
    expect(noName.status).toBe(400);
    expect((await noName.json()).message).toContain("名字");
    const c2 = await (await apiAs(guest, "api/comments", { body: "颜色淡一点", name: "设计小周", at: "/refund/1?__mock=preset:failed" })).json();
    expect(c2).toMatchObject({ seq: 2, scene: "failed", author: { userId: null, keyId: key.id, name: "设计小周" }, mine: true, canManage: false });
    const closeOthers = await apiAs(guest, `api/comments/${c1.id}`, { status: "dropped" });
    expect(closeOthers.status).toBe(403);
    expect((await apiAs(guest, `api/comments/${c2.id}`, { status: "dropped" })).status).toBe(403);
    expect(await (await apiAs(guest, `api/comments/${c2.id}`, { body: "失败提示的颜色淡一点" })).json()).toMatchObject({ body: "失败提示的颜色淡一点", status: "open" });
    expect((await apiAs(guest, `api/comments/${c1.id}`, { body: "改别人的" })).status).toBe(403);
    // The member who wrote it may close their own.
    expect(await (await apiAs(lin, `api/comments/${c1.id}`, { status: "dropped" })).json()).toMatchObject({ status: "dropped" });
    expect(await (await apiAs(lin, `api/comments/${c1.id}`, { status: "open" })).json()).toMatchObject({ status: "open" });
    // Someone else's preview cannot see these comments: the key is this preview's only.
    expect((await listComments(app, { keyId: key.id, name: "x" }, protoId, { preview: previewId })).map((c) => c.seq)).toEqual([1, 2]);
    await expect(() => listComments(app, { keyId: key.id, name: "x" }, protoId, { preview: "pvother" })).rejects.toThrow(/没有这个原型/);
  }, 180_000);

  it("网页和扩展的接口按空间限定；改状态要是提的人、发起人或本人", async () => {
    const web = Fastify();
    registerUiDesignCommentRoutes(web, app, (req) => String(req.headers["x-user"]));
    const as = (user: string, method: "GET" | "POST", url: string, payload?: object) => web.inject({ method, url, headers: { "x-user": user }, ...(payload ? { payload } : {}) });
    expect((await as("wang", "GET", `/api/uidesign/protos/${protoId}/comments`)).statusCode).toBe(404);
    expect((await as("wang", "POST", `/api/uidesign/protos/${protoId}/comments`, { body: "看不到也想提" })).statusCode).toBe(404);
    const c3 = (await as("lin", "POST", `/api/uidesign/protos/${protoId}/comments`, { body: "空态文案改成“暂无退款”" })).json();
    expect(c3).toMatchObject({ seq: 3, source: "web", selector: null, scene: null });
    // The extension: the tab's page names the prototype and the scene; the styles go after the words.
    const target = (await as("lin", "GET", `/api/uidesign/comment-target?url=${encodeURIComponent(`${pv}/pv/${previewId}/refund/1?__mock=preset:failed`)}`)).json();
    expect(target).toMatchObject({ proto: { id: protoId, version: 1 }, scene: "failed" });
    expect((await as("lin", "GET", `/api/uidesign/comment-target?url=${encodeURIComponent("http://shop.example.test/refund/1")}`)).statusCode).toBe(404);
    expect((await as("wang", "GET", `/api/uidesign/comment-target?url=${encodeURIComponent(`${pv}/pv/${previewId}/`)}`)).statusCode).toBe(404);
    const c4 = (await as("lin", "POST", `/api/uidesign/protos/${protoId}/comments`, {
      source: "extension", body: "按钮间距太挤", pageUrl: `${pv}/pv/${previewId}/refund/1?__mock=preset:failed`, selector: "button.withdraw", anchor: { text: "撤回", rect: { x: 1, y: 2, w: 3, h: 4 } },
      note: "- 样式 · 盒子：内边距 4px 8px\n- 间距：到 `button.cancel` 4px", image: { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"), name: "按钮.png" },
    })).json();
    expect(c4).toMatchObject({ seq: 4, source: "extension", scene: "failed", selector: "button.withdraw", anchor: { text: "撤回", path: "/refund/1?__mock=preset:failed" } });
    expect(c4.body).toContain("按钮间距太挤\n\n---\n附注（浏览器扩展量的）：\n- 样式 · 盒子");
    expect(c4.images[0].url).toMatch(/^\/api\/artifacts\//);
    expect(c4.shotId).toBeTruthy();
    // lin wrote 3: may close it; wang may not see it; lin may not close the owner's; the owner (who started it) may close lin's.
    const ownerC = await addComment(app, { userId: "owner" }, protoId, { body: "整体留白再多一点", source: "web" });
    expect((await as("lin", "POST", `/api/uidesign/comments/${ownerC.id}`, { status: "dropped" })).statusCode).toBe(403);
    expect((await as("wang", "POST", `/api/uidesign/comments/${c3.id}`, { status: "dropped" })).statusCode).toBe(404);
    expect((await as("owner", "POST", `/api/uidesign/comments/${c3.id}`, { status: "dropped" })).json()).toMatchObject({ status: "dropped" });
    expect((await as("lin", "POST", `/api/uidesign/comments/${c3.id}`, { status: "open" })).json()).toMatchObject({ status: "open" });
    expect((await as("lin", "GET", `/api/uidesign/protos/${protoId}/comments?status=open`)).json().comments.map((c: { seq: number }) => c.seq)).toEqual([1, 2, 3, 4, 5]);
    await web.close();
  });

  it("飞书里回复版本消息记成批注，同一条只记一次", async () => {
    // The channel noted what the version's message became in Feishu.
    await addMessage(app, conv, "assistant", "原型「退款撤回」第 1 版", null, { uidesignProto: protoId, version: 1, larkMessageId: "om_version1" });
    await noteVersionMessage(app, await getProto(app, protoId), 1);
    expect(await versionOfLarkMessage(app, "om_other", "om_version1")).toEqual({ proto: protoId, version: 1 });
    const c = await larkReplyComment(app, { messageId: "om_reply1", parentId: "om_version1", userId: null, senderName: "产品小林", text: "标题字号大一号" });
    expect(c).toMatchObject({ source: "lark", version: 1, author: { userId: null, keyId: null, name: "产品小林" }, selector: null });
    expect(await larkReplyComment(app, { messageId: "om_reply1", parentId: "om_version1", userId: null, senderName: "产品小林", text: "标题字号大一号" })).toBeNull();
    expect(await larkReplyComment(app, { messageId: "om_reply2", parentId: "om_unrelated", userId: "lin", senderName: "小林", text: "x" })).toBeNull();
    // Closed so the batch below is the five before it.
    await getComment(app, c!.id);
    await addComment(app, { userId: "owner" }, protoId, { body: "占位", source: "web" });
  });

  it("按批注改：待改的一批交给处理者 → 在改 → 新版本里改好的记上、没改的退回待改", async () => {
    const ctx: ToolContext = { app, userId: "owner", actor: "user", runId: null, spaceId: "shop", spaces: null, tools: null };
    const before = (await callTool(ctx, "uidesign_proto_comments", { proto: protoId, status: "open" })).text;
    expect(before).toContain("#4［待改］小林（浏览器扩展，第 1 版）：场景 failed，元素 `button.withdraw`");
    expect(before).toContain("#6［待改］产品小林（飞书回复");
    const openSeqs = (await listComments(app, { userId: "owner" }, protoId, { status: "open" })).map((c) => c.seq);
    expect(openSeqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const steps = script([
      { call: "uidesign_proto_comments", args: { proto: protoId } },
      { call: "uidesign_proto_comments", args: { proto: protoId, update: [{ comment: 1, status: "done", note: "按钮上移到标题下面" }, { comment: 2, status: "ask", note: "淡到什么程度？给个色值" }, { comment: 99, status: "done", note: "x" }] } },
      { write: "src/refund.css", text: ".a{margin-top:8px}\n" },
      { call: "uidesign_proto_snapshot", args: { note: "按批注改了第一批", scenes } },
    ]);
    const r = await handOffComments(app, "owner", protoId, steps);
    expect(r.comments.map((c) => c.seq)).toEqual(openSeqs);
    // Marked at once: someone looking now sees them being changed; a second hand-off finds nothing open.
    expect((await listComments(app, { userId: "owner" }, protoId, { status: "doing" })).map((c) => c.seq)).toEqual(openSeqs);
    await expect(() => handOffComments(app, "owner", protoId)).rejects.toThrow(/没有待改的批注/);
    const said = await done(r.runId);
    expect(said.results.map((x) => x.isError)).toEqual([false, false, false]);
    expect(said.results[0].text).toContain("这一批在改");
    expect(said.results[1].text).toContain("#99：没有这条批注");
    expect(said.results[2].text).toContain("已存为第 2 版");
    expect(said.results[2].text).toContain("改了 1 条");
    const after = await listComments(app, { userId: "owner" }, protoId);
    expect(after.find((c) => c.seq === 1)).toMatchObject({ status: "done", fixedIn: 2, reply: "按钮上移到标题下面" });
    expect(after.find((c) => c.seq === 2)).toMatchObject({ status: "open", fixedIn: null, reply: "淡到什么程度？给个色值" });
    expect(after.filter((c) => c.status === "open").map((c) => c.seq)).toEqual([2, 3, 4, 5, 6, 7]);
    // The version's message lists what was changed and what was not.
    const message = (await threadMessages(app, conv, { limit: 30 })).map((m) => m.text).join("\n");
    expect(message).toContain("改了 1 条：\n- #1（小林）撤回按钮太靠下 → 按钮上移到标题下面");
    expect(message).toContain("- #2（设计小周）失败提示的颜色淡一点：淡到什么程度？给个色值");
    expect(message).toContain("- #3（小林）空态文案改成“暂无退款”：处理者没说原因");
    // Version 2's list: what it fixed and what is still open from before.
    expect((await listComments(app, { userId: "owner" }, protoId, { version: 2 })).map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await listComments(app, { userId: "owner" }, protoId, { version: 1 })).map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // Through the tool for the main assistant.
    const handed = (await callTool(ctx, "uidesign_proto_continue", { proto: protoId, comments: true, request: script([]) })).text;
    expect(handed).toMatch(/已把 6 条批注（#2、#3、#4、#5、#6、#7）作为一批交给原型「退款撤回」的处理者/);
    await waitForRun(app, (await getProto(app, protoId)).runId!);
    // That turn handed in nothing: the next hand-off takes the batch back as open.
    const again = await handOffComments(app, "owner", protoId, script([]));
    expect(again.comments.map((c) => c.seq)).toEqual([2, 3, 4, 5, 6, 7]);
    await waitForRun(app, again.runId);
    // Outside a prototyper's run the update is refused.
    expect((await callTool(ctx, "uidesign_proto_comments", { proto: protoId, update: [{ comment: 2, status: "done", note: "x" }] })).text).toContain("只有原型处理者");
  }, 180_000);
});
