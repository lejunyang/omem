import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { overlayScript } from "../../../src/loops/uidesign/comment-overlay.ts";
import { getComment, handOffComments, listComments, PATCH_HINT } from "../../../src/loops/uidesign/comments.ts";
import { answerOverlay } from "../../../src/loops/uidesign/comments-preview.ts";
import { setLintSpecForTests } from "../../../src/loops/uidesign/lint.ts";
import { checkPatch, overlayTokens, patchSentence } from "../../../src/loops/uidesign/patches.ts";
import { getProto, setProtoWaitForTests, startProto } from "../../../src/loops/uidesign/protos/index.ts";
import { tweakChoices, tweakMatch, type PanelTokens } from "../../../src/loops/uidesign/tweak-overlay.ts";
import type { Spec } from "../../../src/loops/uidesign/types.ts";
import type { PreviewViewer } from "../../../src/kernel/preview/preview-hooks.ts";
import { testApp } from "../../helpers.ts";

const lintSpec = JSON.parse(readFileSync(join(import.meta.dirname, "../../fixtures", "uidesign", "lint-spec.json"), "utf8")) as Spec;

// ---- the panel's pure parts ---------------------------------------------------------------------

describe("调值面板的候选和档位", () => {
  const tokens: PanelTokens = { space: [0, 4, 8, 12, 16, 24, 32, 48, 64], radius: [0, 4, 8], fontSize: [12, 14, 16, 20], fontWeight: [400, 500, 600], lineHeight: [{ name: "body", value: 22 }, { name: "ratio", value: 1.5 }], colors: [{ name: "text", value: "#1F2328" }, { name: "text-secondary", value: "#59636E" }] };
  const lower = (v: string) => v.trim().toLowerCase();

  it("候选：间距档里离现值最近的 8 个，颜色带名字和色块；宽高和没有规范时没有候选", () => {
    const pad = tweakChoices("padding-top", tokens, "13px");
    expect(pad).toHaveLength(8);
    expect(pad.map((c) => c.label)).toEqual(["0", "4", "8", "12", "16", "24", "32", "48"]);
    expect(pad[3]).toEqual({ value: "12px", token: "space.12", label: "12" });
    expect(tweakChoices("gap", tokens, "60px").map((c) => c.label)).toEqual(["4", "8", "12", "16", "24", "32", "48", "64"]);
    expect(tweakChoices("color", tokens, "")[1]).toEqual({ value: "#59636E", token: "color.text-secondary", label: "text-secondary", swatch: "#59636E" });
    expect(tweakChoices("line-height", tokens, "")).toEqual([{ value: "22px", token: "font.lineHeight.body", label: "body 22" }, { value: "1.5", token: "font.lineHeight.ratio", label: "ratio 1.5" }]);
    expect(tweakChoices("font-weight", tokens, "700").map((c) => c.value)).toEqual(["400", "500", "600"]);
    expect(tweakChoices("width", tokens, "100px")).toEqual([]);
    expect(tweakChoices("padding-top", null, "8px")).toEqual([]);
  });

  it("填的值是哪个 token、在不在档位里", () => {
    expect(tweakMatch("padding-top", "8px", tokens, lower)).toEqual({ token: "space.8", offScale: false });
    expect(tweakMatch("margin-left", "-16px", tokens, lower)).toEqual({ token: "space.16", offScale: false });
    expect(tweakMatch("padding-top", "10px", tokens, lower)).toEqual({ offScale: true });
    expect(tweakMatch("padding-top", "1rem", tokens, lower)).toEqual({ token: "space.16", offScale: false });
    expect(tweakMatch("padding-top", "auto", tokens, lower)).toEqual({ offScale: false });
    expect(tweakMatch("width", "333px", tokens, lower)).toEqual({ offScale: false });
    expect(tweakMatch("color", "#59636e", tokens, lower)).toEqual({ token: "color.text-secondary", offScale: false });
    expect(tweakMatch("background-color", "#123456", tokens, lower)).toEqual({ offScale: true });
    expect(tweakMatch("font-weight", "bold", tokens, lower)).toEqual({ offScale: true });
    expect(tweakMatch("font-weight", "500", tokens, lower)).toEqual({ token: "font.weight.500", offScale: false });
    expect(tweakMatch("line-height", "22px", tokens, lower)).toEqual({ token: "font.lineHeight.body", offScale: false });
    expect(tweakMatch("line-height", "1.5", tokens, lower)).toEqual({ token: "font.lineHeight.ratio", offScale: false });
    expect(tweakMatch("line-height", "1.4", tokens, lower)).toEqual({ offScale: true });
    expect(tweakMatch("font-size", "15px", tokens, lower)).toEqual({ offScale: true });
    expect(tweakMatch("padding-top", "8px", null, lower)).toEqual({ offScale: false });
  });

  it("浮层脚本能解析，带着调值面板；补丁的校验和那句人话", () => {
    const js = overlayScript("/pv/pvabc/__omem/");
    expect(() => new Function(js)).not.toThrow();
    for (const part of ["调样式", "存成补丁", "再套上看看", "只改这一个", "tweakChoices", "上内边距"]) expect(js).toContain(part);
    // Small enough to send with every page.
    expect(js.length).toBeLessThan(80_000);

    const p = checkPatch({ selector: "#app > button.withdraw", tag: "button", text: "撤回", changes: [
      { prop: "padding-top", from: "12px", to: "8px", token: "space.8" },
      { prop: "color", from: "rgb(31, 35, 40)", to: "#59636E", token: "color.text-secondary" },
      { prop: "font-size", from: "14px", to: "15px", offScale: true },
    ] });
    expect(p.scope).toBe("one");
    expect(patchSentence(p)).toBe("撤回按钮：上内边距 12 → 8（space.8），文字颜色换成 text-secondary，字号 14 → 15（不在档位里）");
    expect(patchSentence(checkPatch({ selector: "li.row", tag: "li", scope: "all", count: 6, changes: [{ prop: "gap", from: "", to: "4px" }] }))).toBe("列表项（这一类 6 个）：间距 （原来没有） → 4");
    expect(() => checkPatch({ selector: "a", changes: [{ prop: "background-color", from: "", to: "url(https://x.test/a.png)" }] })).toThrow(/普通的样式值/);
    expect(() => checkPatch({ selector: "a", changes: [{ prop: "color", from: "", to: "red; position: fixed" }] })).toThrow(/普通的样式值/);
    expect(() => checkPatch({ selector: "a", changes: [{ prop: "position", from: "", to: "fixed" }] })).toThrow(/不能调这个属性/);
    expect(() => checkPatch({ selector: "a", changes: [{ prop: "gap", from: "", to: "4px" }, { prop: "gap", from: "", to: "8px" }] })).toThrow(/写了两次/);
    expect(() => checkPatch({ selector: "a", changes: [] })).toThrow();

    const t = overlayTokens(lintSpec);
    expect(t.space).toEqual([4, 8, 12, 16, 24, 32]);
    expect(t.colors.find((c) => c.name === "text")).toEqual({ name: "text", value: "rgba(0, 0, 0, 0.88)" });
    expect(t.lineHeight.find((l) => l.name === "ratio")).toEqual({ name: "ratio", value: 1.5 });
  });
});

// ---- storing patches on the preview page, and the batch to the prototyper ---------------------------

const gitIn = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const script = (steps: unknown[]) => `PROTO_SCRIPT:${Buffer.from(JSON.stringify(steps)).toString("base64")}`;
const app = await testApp();
const node = process.execPath;
let promptLog = "";
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  promptLog = join(mkdtempSync(join(tmpdir(), "omem-tweak-log-")), "prompts.log");
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-proto", FAKE_PROMPT_LOG: promptLog } })];
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  const repoDir = mkdtempSync(join(tmpdir(), "omem-tweak-repo-"));
  writeFileSync(join(repoDir, "README.md"), "示例商城\n");
  gitIn(repoDir, "init", "-q", "-b", "main");
  gitIn(repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A");
  gitIn(repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
  await updateSpace(app, "shop-web", { settings: { previewCommands: `原型: "${node}" -e 0`, setupCommand: "none", uidesign: { repoProto: { command: "原型", sceneParam: "__mock=preset:{scene}", paths: ["src/**"] } } } });
  setLintSpecForTests(() => lintSpec);
  setProtoWaitForTests(1_000);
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
const scenes = [{ name: "pending", title: "审核中", path: "/refund/1" }];

describe("样式补丁", () => {
  it("在预览页上存补丁（成员、访客），读不了的人和不合法的值被拒；按批注改时结构化交出，写不回的退成普通批注", async () => {
    const conv = (await createThread(app, { spaceId: "shop", channel: "web", userId: "owner" })).id;
    const { proto, runId } = await startProto(app, { userId: "owner", repoSpace: "shop-web", title: "退款撤回", conversationId: conv,
      brief: `退款详情页加撤回。${script([{ write: "src/refund.css", text: ".withdraw{padding-top:12px}\n" }, { call: "uidesign_proto_snapshot", args: { note: "第一版", scenes } }])}` });
    const first = await done(runId);
    expect(first.results[0].isError, first.results[0].text).toBe(false);
    let previewId = (await getProto(app, proto.id)).previewId;
    if (!previewId) {
      previewId = "pvtweak1";
      await run(app.db, "update uidesign_protos set preview_id = ? where id = ?", previewId, proto.id);
    }
    const ask = async (viewer: PreviewViewer, path: string, body?: unknown) => {
      const r = await answerOverlay(app, {
        preview: previewId!, space: "shop-web", port: 1, method: body ? "POST" : "GET", url: `/pv/${previewId}/__omem/${path}`, path: `/__omem/${path}`, base: `/pv/${previewId}/`,
        headers: { "x-omem-comments": "1", referer: `http://pv.example.test/pv/${previewId}/refund/1` }, viewer, body: async () => Buffer.from(body ? JSON.stringify(body) : ""),
      });
      return { status: r!.status, json: JSON.parse(String(r!.body)) };
    };
    // The state carries the spec's values for the panel.
    const state = await ask({ userId: "lin" }, `api/state?at=${encodeURIComponent("/refund/1?__mock=preset:pending")}`);
    expect(state.status).toBe(200);
    expect(state.json.tokens).toMatchObject({ spec: "shop-lint", space: [4, 8, 12, 16, 24, 32], fontSize: [12, 14, 16, 20, 24] });

    const patch = { selector: "#app > button.withdraw", tag: "button", text: "撤回", src: "src/refund/Withdraw.vue:12", changes: [
      { prop: "padding-top", from: "12px", to: "8px", token: "space.8" },
      { prop: "color", from: "rgb(0, 0, 0)", to: "rgba(0, 0, 0, 0.65)", token: "color.text-secondary" },
    ] };
    const at = "/refund/1?__mock=preset:pending";
    const anchor = { text: "撤回", rect: { x: 10, y: 20, w: 80, h: 30 }, viewport: { w: 1440, h: 900 } };
    const mine = await ask({ userId: "lin" }, "api/comments", { body: "", at, selector: "#app > button.withdraw", anchor, patch });
    expect(mine.status, JSON.stringify(mine.json)).toBe(200);
    expect(mine.json).toMatchObject({ seq: 1, source: "preview", scene: "pending", selector: "#app > button.withdraw", author: { userId: "lin" }, patch: { scope: "one", changes: [{ prop: "padding-top", to: "8px" }, { prop: "color" }] } });
    expect(mine.json.body).toBe("撤回按钮：上内边距 12 → 8（space.8），文字颜色换成 text-secondary");
    // A key link's holder may keep a patch too (a name first), a whole kind of elements; words after the sentence.
    const noName = await ask({ keyId: "k1" }, "api/comments", { at, patch });
    expect(noName.status).toBe(400);
    const guest = await ask({ keyId: "k1" }, "api/comments", { at, name: "设计小周", body: "列表行再松一点", patch: { selector: "li.refund-row", tag: "li", scope: "all", count: 5, changes: [{ prop: "gap", from: "8px", to: "13px", offScale: true }] } });
    expect(guest.status).toBe(200);
    expect(guest.json.body).toBe("列表项（这一类 5 个）：间距 8 → 13（不在档位里）\n\n列表行再松一点");
    expect(guest.json).toMatchObject({ selector: "li.refund-row", author: { keyId: "k1", name: "设计小周" } });
    // Nothing that loads or escapes a declaration; nobody who may not read the space.
    const bad = await ask({ userId: "lin" }, "api/comments", { at, patch: { selector: "a", changes: [{ prop: "background-color", from: "", to: "url(https://x.test/t.png)" }] } });
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain("普通的样式值");
    expect((await ask({ userId: "wang" }, "api/comments", { at, patch })).status).toBe(404);
    // A third comment, words only.
    expect((await ask({ userId: "owner" }, "api/comments", { at, body: "标题再大一号" })).status).toBe(200);
    // The state shows the patches back.
    const after = await ask({ userId: "owner" }, `api/state?at=${encodeURIComponent(at)}`);
    expect(after.json.comments.map((c: { seq: number; patch: unknown }) => [c.seq, !!c.patch])).toEqual([[1, true], [2, true], [3, false]]);

    // “按批注改”: the patches go as they are; the prototyper writes #1 back, cannot place #2, leaves #3 open.
    const steps = script([
      { call: "uidesign_proto_comments", args: { proto: proto.id, status: "doing" } },
      { write: "src/refund.css", text: ".withdraw{padding-top:var(--space-8);color:var(--text-secondary)}\n" },
      { call: "uidesign_proto_comments", args: { proto: proto.id, update: [
        { comment: 1, status: "done", note: "Withdraw 的内边距和颜色换成了 token 变量" },
        { comment: 2, status: "cannot", note: "列表行是 Table 组件画的，行间距要换组件的 size，不是 gap" },
        { comment: 3, status: "cannot", note: "不是补丁" },
      ] } },
      { call: "uidesign_proto_snapshot", args: { note: "按批注改", scenes } },
    ]);
    const handed = await handOffComments(app, "owner", proto.id, steps);
    expect(handed.comments.map((c) => c.seq)).toEqual([1, 2, 3]);
    const said = await done(handed.runId);
    expect(said.results.map((x) => x.isError)).toEqual([false, false, false]);
    // What the prototyper read: the patch with exact values, tokens, selector, text, where in the source.
    const listed = said.results[0].text;
    expect(listed).toContain("样式补丁（只改这一个元素；选择器 `#app > button.withdraw`；元素的文字“撤回”；源码位置 src/refund/Withdraw.vue:12）：");
    expect(listed).toContain("- padding-top: 12px → 8px（token space.8）");
    expect(listed).toContain("- color: rgb(0, 0, 0) → rgba(0, 0, 0, 0.65)（token color.text-secondary）");
    expect(listed).toContain("样式补丁（改这一类（选择器命中 5 个元素）；选择器 `li.refund-row`");
    expect(listed).toContain("- gap: 8px → 13px（不在规范的档位里，设计同学自己填的值）");
    expect(said.results[1].text).toContain("#2：写不回，已退成普通批注");
    expect(said.results[1].text).toContain("#3：这条不是样式补丁");
    // The batch's text told how to write patches back.
    expect(readFileSync(promptLog, "utf8")).toContain(JSON.stringify(PATCH_HINT).slice(1, 60));
    const c = await listComments(app, { userId: "owner" }, proto.id);
    expect(c.find((x) => x.seq === 1)).toMatchObject({ status: "done", fixedIn: 2 });
    const back = c.find((x) => x.seq === 2)!;
    expect(back).toMatchObject({ status: "open", batchRun: null, fixedIn: null, reply: "列表行是 Table 组件画的，行间距要换组件的 size，不是 gap" });
    expect(back.patch).toMatchObject({ scope: "all", changes: [{ prop: "gap", to: "13px" }], writeback: { state: "cannot", runId: handed.runId } });
    expect(c.find((x) => x.seq === 3)).toMatchObject({ status: "open" });
    expect(said.results[2].text).toContain("样式补丁写不回 1 条，退成普通批注（补丁留着）");
    const message = (await threadMessages(app, conv, { limit: 30 })).map((m) => m.text).join("\n");
    expect(message).toContain("- #2（设计小周）列表项（这一类 5 个）：间距 8 → 13（不在档位里）：列表行是 Table 组件画的");
    // Handed again, the patch that did not go in is an ordinary comment: shown with why, not as one to write back.
    expect((await getComment(app, back.id)).patch?.writeback?.note).toContain("Table");
  }, 180_000);
});
