import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { previewRoute, startPreview, stopPreview } from "../../../src/kernel/preview/previews.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { run } from "../../../src/core/db.ts";
import { commitLibrary } from "../../../src/core/git.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { checkFindings, getCheck, listChecks, updateFindings } from "../../../src/loops/uidesign/checks.ts";
import { findPairs, pageKey, parseBaseline } from "../../../src/loops/uidesign/compare-check.ts";
import { registerUiDesignCompareRoutes } from "../../../src/loops/uidesign/http/compare.ts";
import { compareMigrated, setOpenProductionForTests, watchMigratedCompare } from "../../../src/loops/uidesign/compare-migrated.ts";
import { setProbeBrowserForTests } from "../../../src/loops/uidesign/probe/server.ts";
import { probeInfo, readProbe, saveProbe } from "../../../src/loops/uidesign/probe/store.ts";
import { recordStage } from "../../../src/loops/uidesign/protos/promote.ts";
import { getProto, protoVersions, setProtoWaitForTests, setSceneCapture, snapshotProto } from "../../../src/loops/uidesign/protos/index.ts";
import type { FigmaNode } from "../../../plugins/figma/probe.ts";
import type { Probe, ProbeNode } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

/**
 * The comparison check wired up (docs/v2/loops/ui-design.md §8.4): three kinds of baseline, statuses carried
 * over, node pairs kept and used again, a prototype version's page checks kept as checks, and the
 * comparison after a prototype is migrated. Figma is a fake answering the host's fetch; the headless
 * browser and the scene capture are stubs.
 */
const app = await testApp();
const owner: ToolContext = { app, userId: OWNER, actor: "user", runId: null, spaceId: "shop", spaces: null, tools: null };
const call = async (name: string, args: Record<string, unknown>, ctx = owner) => {
  const r = await callTool(ctx, name, args);
  if (r.isError) throw new Error(r.text);
  return r.text;
};
const node = (id: string, sel: string, tag: string, box: ProbeNode["box"], style: ProbeNode["style"] = {}, children: ProbeNode[] = [], extra: Partial<ProbeNode> = {}): ProbeNode =>
  ({ id, sel, tag, box, style, children, ...extra });
/** A refund card on a page: a column with padding, a title, a primary button. `top`: its top padding; `title`: the title's color. */
const card = (o: { top?: number; title?: string; ids?: string } = {}): ProbeNode => {
  const p = o.ids ?? "n";
  return node(`${p}2`, ".refund-card", "div", [100, 200, 360, 180], { bg: "#FFFFFF", pad: [o.top ?? 16, 20, 16, 20], dir: "column", gap: 12, radius: 8 }, [
    node(`${p}3`, ".refund-card > h3", "h3", [20, o.top ?? 16, 320, 22], { color: o.title ?? "#1F2328", fontSize: 16, fontWeight: 600, lineHeight: 22 }, [], { text: "申请退款" }),
    node(`${p}4`, ".refund-card > button", "button", [20, (o.top ?? 16) + 34, 88, 32], { bg: "#1F6FEB", radius: 4 }, [
      node(`${p}5`, ".refund-card > button > span", "span", [16, 6, 56, 20], { color: "#FFFFFF", fontSize: 14, fontWeight: 400, lineHeight: 20 }, [], { text: "提交" }),
    ], { comp: { name: "Button", variants: { Type: "Primary" } } }),
  ]);
};
const page = (o: { top?: number; title?: string; url?: string; scene?: string; extra?: ProbeNode[]; ids?: string } = {}): Probe => ({
  source: "server", url: o.url ?? "http://127.0.0.1:5173/pv/pvabc/refund/1", viewport: [1440, 900], dpr: 1, at: now(), ...(o.scene ? { scene: o.scene } : {}),
  root: node(`${o.ids ?? "n"}1`, "body", "body", [0, 0, 1440, 900], {}, [card(o), ...(o.extra ?? [])]),
});

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
/** The same card drawn in Figma, its padding 24 on top; the button an instance of a set Figma calls “按钮”. */
const FIGMA_CARD: FigmaNode = {
  id: "1:2", name: "退款卡片", type: "FRAME", absoluteBoundingBox: box(100, 200, 360, 188),
  layoutMode: "VERTICAL", itemSpacing: 12, paddingTop: 24, paddingRight: 20, paddingBottom: 16, paddingLeft: 20,
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }], cornerRadius: 8,
  children: [
    { id: "1:3", name: "标题", type: "TEXT", characters: "申请退款", absoluteBoundingBox: box(120, 224, 320, 22), fills: [{ type: "SOLID", color: { r: 0.122, g: 0.137, b: 0.157 } }], style: { fontSize: 16, fontWeight: 600, lineHeightPx: 22 } },
    { id: "1:4", name: "按钮", type: "INSTANCE", componentId: "10:1", absoluteBoundingBox: box(120, 258, 88, 32), fills: [{ type: "SOLID", color: { r: 0.122, g: 0.435, b: 0.922 } }], cornerRadius: 4,
      children: [{ id: "I1:4;10:2", name: "文字", type: "TEXT", characters: "提交", absoluteBoundingBox: box(136, 264, 56, 20), fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }], style: { fontSize: 14, fontWeight: 400, lineHeightPx: 20 } }] },
  ],
};
const FIGMA_LIBRARY = { components: { "10:1": { key: "ck1", name: "Type=Primary", componentSetId: "10:0" } }, componentSets: { "10:0": { key: "sk1", name: "按钮" } } };
let figmaCalls = 0;
setAuthFetchForTests((async (url: string | URL | Request) => {
  const u = String(url);
  if (/\/v1\/files\/K1\/nodes\?ids=1%3A2&depth=\d$/.test(u)) {
    figmaCalls++;
    return new Response(JSON.stringify({ name: "示例商城", lastModified: "2026-12-01T10:00:00Z", nodes: { "1:2": { document: FIGMA_CARD, ...FIGMA_LIBRARY } } }), { headers: { "content-type": "application/json" } });
  }
  return new Response(`no route ${u}`, { status: 404 });
}) as typeof fetch);

const gitIn = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();

/** A prototype whose version 1 (confirmed) kept a probe per scene. */
async function seedProto(id: string, scenes: { name: string; probe: string | null }[], opts: { conversationId?: string; promoteRun?: string } = {}) {
  const at = now();
  await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at,stage,stages,promote,promote_run_id)
    values(?,?,?,?,?,?,?,null,null,null,'repo',?,null,'confirmed',1,1,null,null,null,null,null,?,?,'confirmed',?,?,?)`,
  id, "shop", "shop-web", "退款撤回弹窗", "退款详情页加撤回入口", OWNER, opts.conversationId ?? null, `proto/${id}`, at, at,
  JSON.stringify([{ stage: "confirmed", by: OWNER, via: "person", at, version: 1 }]),
  opts.promoteRun ? JSON.stringify({ runId: opts.promoteRun, by: OWNER, at, version: 1 }) : null, opts.promoteRun ?? null);
  await run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
    values(?,?,1,'abc',null,'第一版',?,?,'[]',0,null,?,?,?,?)`, `udv-${id}`, id,
  JSON.stringify(scenes.map((s) => ({ name: s.name, path: "/refund/1", url: null, opened: true, ...(s.probe ? { probe: s.probe } : {}) }))),
  JSON.stringify({ quick: null, lint: { skipped: "没有" }, pages: { captured: 0, errors: 0, warns: 0 }, scenes: { total: scenes.length, opened: scenes.length, failed: 0, unchecked: 0 } }), OWNER, at, at, at);
}

beforeAll(async () => {
  cpSync(join(import.meta.dirname, "../../fixtures", "uidesign", "example-spec"), join(app.libraryDir, "_uidesign", "example-shop"), { recursive: true });
  commitLibrary(app.libraryDir, "test: spec");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await updateSpace(app, "shop", { settings: { uidesign: { spec: "example-shop" } } });
  await loadPlugins(app);
  await storeConnection(app, {
    userId: OWNER, provider: "connect-figma", accountId: "o", accountName: "本人", accessToken: "tok-figma", expiresIn: 3600,
    scopes: ["current_user:read", "file_content:read", "file_metadata:read", "library_content:read"],
  });
});
afterAll(() => {
  setAuthFetchForTests(null);
  setSceneCapture(null);
  setOpenProductionForTests(null);
  setProbeBrowserForTests(null);
  setProtoWaitForTests(null);
});

describe("基准的写法", () => {
  it("三种基准和认不出的", () => {
    expect(parseBaseline("prbabcdefghijkl0123")).toEqual({ kind: "probe", id: "prbabcdefghijkl0123" });
    expect(parseBaseline("figma:K1:1:2")).toEqual({ kind: "figma", file: "K1", node: "1:2" });
    expect(parseBaseline("https://www.figma.com/design/K1/示例商城?node-id=1-2")).toEqual({ kind: "figma", file: "K1", node: "1:2" });
    expect(parseBaseline("proto:udpabc1:2:审核中:可撤回")).toEqual({ kind: "proto", id: "udpabc1", version: 2, scene: "审核中:可撤回" });
    expect(parseBaseline("proto:udpabc1:pending")).toEqual({ kind: "proto", id: "udpabc1", scene: "pending" });
    expect(() => parseBaseline("某个页面")).toThrow(/认不出基准/);
    expect(pageKey(page({ scene: "pending" }))).toEqual({ page: "/refund/1#scene=pending", root: "body" });
  });
});

describe("对照检查", () => {
  it("快照句柄作基准：存成 compare 检查，再查时沿用忽略；默认也跑页面检查", async () => {
    const expected = saveProbe(app, null, page({ top: 24, ids: "e" }), "shop");
    const actual = saveProbe(app, null, page(), "shop");
    const text = await call("uidesign_check", { probe: actual, baseline: expected, target: "退款详情 · 审核中" });
    expect(text).toContain("对照：页面快照");
    expect(text).toContain("compare.relation.pad");
    const [cmp] = await listChecks(app, null, { target: "退款详情 · 审核中", kind: "compare" });
    expect(cmp).toMatchObject({ kind: "compare", baseline: `probe:${expected}`, baselineProbeId: expected, probeId: actual, outcome: "errors" });
    expect(await listChecks(app, null, { target: "退款详情 · 审核中", kind: "page" })).toHaveLength(1);
    const pad = (await checkFindings(app, cmp.id, "open")).find((f) => f.rule === "compare.relation.pad")!;
    await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, [{ id: pad.id, status: "ignored", note: "卡片顶部留白按页面的来" }]);
    // Checked again (a new probe of the same page): the ignored one stays ignored, with its note.
    const again = saveProbe(app, null, page({ ids: "m" }), "shop");
    const text2 = await call("uidesign_check", { probe: again, baseline: expected, target: "退款详情 · 审核中", rules: false });
    expect(text2).not.toContain("compare.relation.pad");
    const checks = await listChecks(app, null, { target: "退款详情 · 审核中", kind: "compare" });
    expect(checks).toHaveLength(2);
    expect(checks[0].summary.ignored).toBeGreaterThanOrEqual(1);
    expect((await checkFindings(app, checks[0].id, "ignored")).find((f) => f.rule === "compare.relation.pad")?.note).toBe("卡片顶部留白按页面的来");
    // rules=false: only the comparison.
    expect(await listChecks(app, null, { target: "退款详情 · 审核中", kind: "page" })).toHaveLength(1);
  });

  it("Figma 节点作基准（假 Figma）：宿主以调用者的连接读、存成快照、组件名按规范换；配不上时提示，给了对应关系就存下，下次自动用上", async () => {
    const actual = saveProbe(app, null, page({ ids: "f" }), "shop");
    // The two roots are the frame and the page's body: without pairs most of the card does not meet.
    const first = await call("uidesign_check", { probe: actual, baseline: "figma:K1:1:2", rules: false });
    expect(figmaCalls).toBe(1);
    expect(first).toContain("对照：Figma 节点 1:2（K1）");
    expect(first).toContain("可以给出对应关系");
    let [cmp] = (await listChecks(app, null, { kind: "compare", space: "shop" })).filter((c) => c.baseline === "figma:K1:1:2");
    expect(cmp.baselineProbeId).toMatch(/^prb/);
    expect(probeInfo(app, cmp.baselineProbeId!)?.space).toBe("shop");
    expect(readProbe(app, cmp.baselineProbeId!)?.source).toBe("figma");
    // Region roots paired by hand (Figma node id ↔ the page's selector): kept for this baseline and page.
    const second = await call("uidesign_check", { probe: actual, baseline: "figma:K1:1:2", rules: false, pairs: [{ expected: "1:2", actual: ".refund-card" }] });
    expect(second).toContain("已存下");
    expect(second).toContain("compare.relation.pad");
    expect(second).not.toContain("compare.component.name");
    const kept = await findPairs(app, "shop", "figma:K1:1:2", "/refund/1", "body");
    expect(kept?.pairs).toEqual([{ expected: "1:2", actual: ".refund-card" }]);
    // Next time, with a new probe of the same page (other node ids), the kept pairs are used.
    const later = saveProbe(app, null, page({ ids: "g" }), "shop");
    const third = await call("uidesign_check", { probe: later, baseline: "figma:K1:1:2", rules: false });
    expect(third).toContain(`用了存下的 1 对对应关系（${kept!.id}）`);
    expect(third).toContain("compare.relation.pad");
    [cmp] = await listChecks(app, null, { kind: "compare", space: "shop" });
    expect(cmp.summary.note).toMatch(/配对 \d+ 对/);
    // Pairs that do not name nodes of either tree are refused.
    await expect(call("uidesign_check", { probe: later, baseline: "figma:K1:1:2", pairs: [{ expected: "9:9", actual: ".nope" }] })).rejects.toThrow(/基准里没有 9:9；页面里没有 \.nope/);
  });

  it("figma_node(save=true) 存成快照句柄，直接作基准", async () => {
    const text = await call("figma_node", { file: "K1", nodes: "1:2", save: true, depth: 6 });
    const handle = /1:2 → (prb[0-9a-z]+)/.exec(text)?.[1];
    expect(handle).toBeTruthy();
    expect(probeInfo(app, handle!)?.space).toBe("shop");
    const actual = saveProbe(app, null, page({ ids: "h" }), "shop");
    const out = await call("uidesign_check", { probe: actual, baseline: handle!, pairs: [{ expected: "1:2", actual: ".refund-card" }], rules: false });
    expect(out).toContain("compare.relation.pad");
  });

  it("原型确认版本作基准：没写版本用确认的那一版；场景不对、没存快照都说清楚", async () => {
    const pendingProbe = saveProbe(app, null, page({ top: 24, ids: "p", scene: "pending" }), "shop-web");
    await seedProto("udpcmp1", [{ name: "pending", probe: pendingProbe }, { name: "failed", probe: null }]);
    const actual = saveProbe(app, null, page({ ids: "q", scene: "pending" }), "shop");
    const text = await call("uidesign_check", { probe: actual, baseline: "proto:udpcmp1:pending", rules: false });
    expect(text).toContain("对照：原型「退款撤回弹窗」第 1 版 · pending");
    expect(text).toContain("compare.relation.pad");
    expect((await listChecks(app, null, { kind: "compare", space: "shop" }))[0]).toMatchObject({ baseline: "proto:udpcmp1:1:pending", baselineProbeId: pendingProbe });
    await expect(call("uidesign_check", { probe: actual, baseline: "proto:udpcmp1:nosuch" })).rejects.toThrow(/没有场景 nosuch；有 pending、failed/);
    await expect(call("uidesign_check", { probe: actual, baseline: "proto:udpcmp1:failed" })).rejects.toThrow(/没有存页面快照/);
    await expect(call("uidesign_check", { probe: actual, baseline: "proto:udpcmp1:3:pending" })).rejects.toThrow(/没有第 3 版/);
    // Someone who cannot read the prototype's spaces does not see it.
    await createUser(app, { id: "wang", name: "小王" });
    await createSpace(app, { id: "wang-own", name: "小王的空间" });
    await addMember(app, "wang-own", "wang", "editor");
    const mine = saveProbe(app, null, page({ ids: "w" }), "wang-own");
    const wang: ToolContext = { ...owner, userId: "wang", spaceId: "wang-own", spaces: ["wang-own"] };
    const refused = await callTool(wang, "uidesign_check", { probe: mine, baseline: "proto:udpcmp1:pending" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("没有这个原型");
  });

  it("对应关系的接口：按能读的空间读、改、删", async () => {
    await createUser(app, { id: "lin", name: "小林" });
    await addMember(app, "shop", "lin", "editor");
    const web = Fastify();
    registerUiDesignCompareRoutes(web, app, (req) => String(req.headers["x-user"] ?? OWNER));
    const put = await web.inject({ method: "PUT", url: "/api/uidesign/pairs", headers: { "x-user": "lin" }, payload: { space: "shop", baseline: "figma:K9:3:4", page: "/orders", pairs: [{ expected: "3:4", actual: "#orders" }] } });
    expect(put.statusCode).toBe(200);
    const id = (put.json() as { pairs: { id: string } }).pairs.id;
    expect((await web.inject({ method: "PUT", url: "/api/uidesign/pairs", headers: { "x-user": "wang" }, payload: { space: "shop", baseline: "x", page: "/", pairs: [] } })).statusCode).toBe(403);
    const list = (await web.inject({ url: "/api/uidesign/pairs?space=shop&baseline=figma:K9:3:4", headers: { "x-user": "lin" } })).json() as { pairs: { id: string; root: string }[] };
    expect(list.pairs).toMatchObject([{ id, root: "body" }]);
    expect((await web.inject({ url: `/api/uidesign/pairs/${id}`, headers: { "x-user": "wang" } })).statusCode).toBe(404);
    expect((await web.inject({ method: "DELETE", url: `/api/uidesign/pairs/${id}`, headers: { "x-user": "lin" } })).statusCode).toBe(200);
    expect(await findPairs(app, "shop", "figma:K9:3:4", "/orders", "body")).toBeNull();
    await web.close();
  });
});

describe("转正后自动对照", () => {
  const capturedUrls: string[] = [];
  it("起得来：逐个场景采正式代码的页面、和确认的版本对照、存检查、在原型的会话里说；不再出现的忽略沿用", async () => {
    const conv = await createThread(app, { spaceId: "shop", channel: "web", userId: OWNER });
    const a = saveProbe(app, null, page({ top: 24, ids: "a", scene: "pending" }), "shop-web");
    const b = saveProbe(app, null, page({ ids: "b", scene: "failed" }), "shop-web");
    await seedProto("udpmig1", [{ name: "pending", probe: a }, { name: "failed", probe: b }, { name: "gone", probe: null }], { conversationId: conv.id, promoteRun: "rpromote1" });
    let stopped = 0;
    setOpenProductionForTests(async () => ({ address: (s) => `http://127.0.0.1:5999/refund/1?__mock=preset:${s.name}`, stop: () => void stopped++ }));
    setSceneCapture(async (url, o) => {
      capturedUrls.push(url);
      return { probe: page({ ids: `c${o.scene}`, url }) };
    });
    const said = await compareMigrated(app, await getProto(app, "udpmig1"));
    expect(said).toContain("对照了 2 个场景");
    expect(said).toMatch(/pending：1 个错误/);
    expect(stopped).toBe(1);
    expect(capturedUrls).toEqual(["http://127.0.0.1:5999/refund/1?__mock=preset:pending", "http://127.0.0.1:5999/refund/1?__mock=preset:failed"]);
    const [c] = await listChecks(app, null, { target: "proto:udpmig1#scene=pending@code" });
    expect(c).toMatchObject({ kind: "compare", spaceId: "shop-web", baseline: "proto:udpmig1:1:pending", baselineProbeId: a, runId: "rpromote1", outcome: "errors" });
    expect((await threadMessages(app, conv.id, { limit: 10 })).map((m) => m.text).join("\n")).toContain("转成正式代码后的自动对照");
    const pad = (await checkFindings(app, c.id, "open")).find((f) => f.rule === "compare.relation.pad")!;
    await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, [{ id: pad.id, status: "ignored", note: "正式页面按新规范" }]);
    expect(await compareMigrated(app, await getProto(app, "udpmig1"))).toMatch(/pending：0 个错误/);
  });

  it("起不来、采不到、没有快照都只说明，不报错；设置关掉时不对照；挂在 migrated 上", async () => {
    const conv = await createThread(app, { spaceId: "shop", channel: "web", userId: OWNER });
    const a = saveProbe(app, null, page({ top: 24, ids: "x", scene: "pending" }), "shop-web");
    await seedProto("udpmig2", [{ name: "pending", probe: a }], { conversationId: conv.id, promoteRun: "rpromote2" });
    setOpenProductionForTests(async () => ({ error: "起不了转正交办工作区的预览：这次交办在这个仓库没有工作区" }));
    expect(await compareMigrated(app, await getProto(app, "udpmig2"))).toContain("没有自动对照。转正本身不受影响");
    setOpenProductionForTests(async () => ({ address: () => "http://127.0.0.1:5999/", stop: () => {} }));
    setSceneCapture(async () => { throw new Error("打开 http://127.0.0.1:5999/ 返回 500"); });
    expect(await compareMigrated(app, await getProto(app, "udpmig2"))).toMatch(/pending：没对照成：打开 .* 返回 500[\s\S]*一个场景也没对照成|一个场景也没对照成[\s\S]*pending：没对照成/);
    await seedProto("udpmig3", [{ name: "pending", probe: null }], { conversationId: conv.id, promoteRun: "rpromote3" });
    expect(await compareMigrated(app, await getProto(app, "udpmig3"))).toContain("没有存页面快照");

    // Through the stage listener: on `migrated` it compares (once registered), not when the setting is off.
    let opened = 0;
    setOpenProductionForTests(async () => {
      opened++;
      return { address: () => "http://127.0.0.1:5999/", stop: () => {} };
    });
    setSceneCapture(async (url) => ({ probe: page({ ids: "z", url }) }));
    watchMigratedCompare();
    (app.config as Record<string, unknown>).uidesign = { compareOnMigrated: false };
    await recordStage(app, "udpmig2", "migrated", { kind: "host" }, { runId: "rpromote2", version: 1 });
    await new Promise((r) => setTimeout(r, 200));
    expect(opened).toBe(0);
    (app.config as Record<string, unknown>).uidesign = { compareOnMigrated: true };
    await seedProto("udpmig4", [{ name: "pending", probe: a }], { conversationId: conv.id, promoteRun: "rpromote4" });
    await recordStage(app, "udpmig4", "migrated", { kind: "host" }, { runId: "rpromote4", version: 1 });
    await vi.waitFor(async () => expect(await listChecks(app, null, { target: "proto:udpmig4#scene=pending@code" })).toHaveLength(1));
    expect(opened).toBe(1);
    expect((await getProto(app, "udpmig4")).stage).toBe("migrated");
  });
});

describe("原型出版本时的页面检查进检查记录", () => {
  let repoDir = "";
  let previewId = "";
  beforeAll(async () => {
    repoDir = mkdtempSync(join(tmpdir(), "omem-compare-repo-"));
    writeFileSync(join(repoDir, "server.mjs"), `
      import { createServer } from "node:http";
      createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<!doctype html><body>" + req.url + "</body>"); })
        .listen(0, "127.0.0.1", () => console.log("dev server"));
    `);
    writeFileSync(join(repoDir, "README.md"), "示例商城\n");
    gitIn(repoDir, "init", "-q", "-b", "main");
    gitIn(repoDir, "add", "-A");
    gitIn(repoDir, "commit", "-q", "-m", "init");
    const base = gitIn(repoDir, "rev-parse", "HEAD");
    gitIn(repoDir, "checkout", "-q", "-b", "proto/udpver1");
    await createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
    await updateSpace(app, "shop-web", { settings: { previewCommands: `原型: "${process.execPath}" server.mjs`, setupCommand: "none", uidesign: { repoProto: { command: "原型", sceneParam: "__mock=preset:{scene}", paths: ["src/**"] } } } });
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop-web", title: "原型", input: { uidesignProto: "udpver1" } });
    await run(app.db, "update runs set status = 'running' where id = ?", r.id);
    await setRunOutput(app, r.id, { worktrees: [{ path: repoDir, space: "shop-web", base, branch: "proto/udpver1" }] });
    previewId = (await startPreview(app, { run: r.id, space: "shop-web" })).id;
    const at = now();
    await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at)
      values('udpver1','shop','shop-web','退款撤回弹窗','加撤回入口',?,null,null,null,null,'repo','proto/udpver1',?,'drafting',0,null,?,?,?,null,null,?,?)`, OWNER, base, previewId, r.id, r.id, at, at);
    setProtoWaitForTests(60_000);
    // The scene's page: the title in a color that is not a token (token-color, an error).
    setSceneCapture(async (url, o) => ({ probe: page({ ids: `v${o.version}`, url, title: "#123456" }) }));
    await vi.waitFor(async () => expect((await previewRoute(app, previewId)).state).toBe("running"), { timeout: 60_000, interval: 500 });
  }, 90_000);
  afterAll(async () => {
    try {
      await stopPreview(app, previewId);
    } catch {
      // gone
    }
  });

  it("每个场景存快照和 page 检查，版本里记检查 id；下一版沿用被忽略的问题，不再算没过；uidesign_probe 认原型 id", async () => {
    const runId = (await getProto(app, "udpver1")).runId!;
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "note.txt"), "第一版\n");
    const v1text = await snapshotProto(app, runId, { note: "第一版", scenes: [{ name: "pending", path: "/refund/1" }] });
    expect(v1text).toContain("已存为第 1 版");
    const [v1] = await protoVersions(app, "udpver1");
    const s1 = v1.scenes[0];
    expect(s1.probe).toMatch(/^prb/);
    expect(s1.page?.errors).toBeGreaterThan(0);
    expect(v1.failing).toBe(true);
    expect(v1text).toContain(`检查 ${s1.page!.check}`);
    const c1 = await getCheck(app, s1.page!.check!);
    expect(c1).toMatchObject({ kind: "page", target: "proto:udpver1#scene=pending", scene: "pending", spaceId: "shop-web", probeId: s1.probe });
    const open = (await checkFindings(app, c1.id, "open")).filter((f) => f.level === "error");
    expect(open.length).toBeGreaterThan(0);
    await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, open.map((f) => ({ id: f.id, status: "ignored" as const, note: "原型里先这样" })));

    writeFileSync(join(repoDir, "src", "note.txt"), "第二版\n");
    await snapshotProto(app, runId, { note: "第二版", scenes: [{ name: "pending", path: "/refund/1" }] });
    const v2 = (await protoVersions(app, "udpver1"))[1];
    const c2 = await getCheck(app, v2.scenes[0].page!.check!);
    expect(c2.summary.ignored).toBe(open.length);
    expect(v2.scenes[0].page?.errors).toBe(0);
    expect(v2.failing).toBe(false);

    // uidesign_probe given the prototype: the scene's page on its preview, by the host.
    let opened = "";
    setProbeBrowserForTests(async (input) => {
      opened = input.url;
      return { value: { ok: true, url: input.url, viewport: [1440, 900], dpr: 1, root: page().root }, png: null };
    });
    const probed = await call("uidesign_probe", { target: "udpver1:pending" });
    expect(probed).toContain("原型「退款撤回弹窗」第 2 版 · pending");
    expect(opened).toMatch(/\/refund\/1\?__mock=preset:pending$/);
    const handle = /页面快照 (prb[0-9a-z]+)/.exec(probed)![1];
    expect(readProbe(app, handle)?.scene).toBe("pending");
    expect(probeInfo(app, handle)?.space).toBe("shop-web");
    await expect(call("uidesign_probe", { target: "udpver1:nosuch" })).rejects.toThrow(/没有场景 nosuch/);
  }, 120_000);
});
