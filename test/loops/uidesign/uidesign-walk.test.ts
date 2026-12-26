import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { commitLibrary } from "../../../src/core/git.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { listChecks } from "../../../src/loops/uidesign/checks.ts";
import { saveProbe } from "../../../src/loops/uidesign/probe/store.ts";
import type { CollectResult } from "../../../src/loops/uidesign/probe/collect.ts";
import type { Probe, ProbeNode } from "../../../src/loops/uidesign/types.ts";
import { parseWalkProbe, walkTarget, type WalkAnswer } from "../../../src/loops/uidesign/walk.ts";
import { registerUiDesignWalkRoutes } from "../../../src/loops/uidesign/http/walk.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
const web = Fastify();
registerUiDesignWalkRoutes(web, app, (req) => String(req.headers["x-user"] ?? OWNER));

const node = (id: string, fields: Partial<ProbeNode> = {}): ProbeNode => ({ id, sel: `.${id}`, tag: "div", box: [0, 0, 240, 96], style: {}, children: [], ...fields });
/** A refund card whose title colour is not a token and whose padding is off the scale. */
const ROOT = node("n0", {
  sel: "body", tag: "body", children: [
    node("card", { sel: "body > div.refund-card", style: { pad: [7, 16, 16, 16] }, children: [
      node("title", { sel: "body > div.refund-card > h3", tag: "h3", text: "申请退款", style: { color: "#1678fe", fontSize: 16, fontWeight: 600, lineHeight: 22 } }),
    ] }),
  ],
});
const collected = (root: ProbeNode = ROOT, url = "https://shop.example.test/refund/1"): string =>
  JSON.stringify({ ok: true, url, title: "退款详情", viewport: [1280, 800], dpr: 1, root, nodes: 3, truncated: false, notes: [] } satisfies CollectResult);

type Done = Extract<WalkAnswer, { state: "done" }>;
const post = async (payload: Record<string, unknown>, user = OWNER) => {
  const res = await web.inject({ method: "POST", url: "/api/uidesign/walk", headers: { "x-user": user }, payload });
  return { status: res.statusCode, body: res.json() as WalkAnswer & { error?: string } };
};

beforeAll(async () => {
  cpSync(join(import.meta.dirname, "../../fixtures", "uidesign", "example-spec"), join(app.libraryDir, "_uidesign", "example-shop"), { recursive: true });
  mkdirSync(join(app.libraryDir, "_uidesign", "broken"), { recursive: true });
  writeFileSync(join(app.libraryDir, "_uidesign", "broken", "tokens.json"), "{ not json");
  commitLibrary(app.libraryDir, "test: specs");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await updateSpace(app, "shop", { settings: { uidesign: { spec: "example-shop" }, sites: [{ host: "shop.example.test" }] } });
  await createSpace(app, { id: "plain", name: "没有规范的空间" });
  await updateSpace(app, "plain", { settings: { sites: [{ host: "plain.example.test" }] } });
  await createSpace(app, { id: "bad", name: "规范坏了" });
  await updateSpace(app, "bad", { settings: { uidesign: { spec: "broken" } } });
  await createUser(app, { id: "lin", name: "小林" });
  await createUser(app, { id: "wang", name: "小王" });
  await addMember(app, "shop", "lin", "editor");
});
afterAll(async () => {
  await web.close();
  app.db.close();
});

describe("走查这一页：POST /api/uidesign/walk", () => {
  it("先问：按站点找到空间和规范，给出认组件的规则；再交快照跑页面检查并存下", async () => {
    const ready = await post({ url: "https://shop.example.test/refund/1?tab=2#top" });
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ state: "ready", space: { id: "shop", name: "示例商城" }, spec: "example-shop", scene: null, target: "https://shop.example.test/refund/1" });
    if (ready.body.state !== "ready") throw new Error("not ready");
    expect(ready.body.collect.components?.length).toBeGreaterThan(0);

    const done = (await post({ url: "https://shop.example.test/refund/1?tab=2", probe: collected() })).body as Done;
    expect(done.state).toBe("done");
    expect(done.page.summary.error).toBeGreaterThan(0);
    const color = done.findings.find((f) => f.rule === "token-color")!;
    expect(color).toMatchObject({ kind: "page", status: "open", sel: "body > div.refund-card > h3", tag: "h3", text: "申请退款", level: "error" });
    expect(done.findings.some((f) => f.rule === "spacing-scale" && f.sel === "body > div.refund-card")).toBe(true);
    const [kept] = await listChecks(app, ["shop"], { target: "https://shop.example.test/refund/1" });
    expect(kept).toMatchObject({ id: done.page.id, kind: "page", spaceId: "shop", spec: "example-shop", probeId: done.probe, createdBy: OWNER });
  });

  it("同一页再查沿用上次忽略的问题；换了查询参数也是同一页", async () => {
    const first = (await post({ url: "https://shop.example.test/refund/2", probe: collected() })).body as Done;
    const color = first.findings.find((f) => f.rule === "token-color")!;
    const { updateFindings } = await import("../../../src/loops/uidesign/checks.ts");
    await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, [{ id: color.id, status: "ignored", note: "品牌色" }]);
    const again = (await post({ url: "https://shop.example.test/refund/2?from=list", probe: collected() })).body as Done;
    expect(again.findings.find((f) => f.rule === "token-color")).toMatchObject({ status: "ignored", note: "品牌色" });
    expect(again.page.summary.ignored).toBe(1);
  });

  it("同一页在两个空间各自走查，忽略和备注只留在原空间", async () => {
    await createSpace(app, { id: "shop-next", name: "新版商城" });
    await updateSpace(app, "shop-next", { settings: { uidesign: { spec: "example-shop" } } });
    const url = "https://shop.example.test/refund/3";
    const checkIn = async (space: string, user = OWNER) => (await post({ url, space, probe: collected(ROOT, url) }, user)).body as Done;
    const first = await checkIn("shop-next");
    const color = first.findings.find((f) => f.rule === "token-color")!;
    const { updateFindings } = await import("../../../src/loops/uidesign/checks.ts");
    await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, [{ id: color.id, status: "ignored", note: "新版品牌色" }]);
    const other = await checkIn("shop", "lin");
    expect(other.findings.find((f) => f.rule === "token-color")).toMatchObject({ status: "open" });
    expect(other.page.summary.ignored).toBe(0);
    const again = await checkIn("shop-next");
    expect(again.findings.find((f) => f.rule === "token-color")).toMatchObject({ status: "ignored", note: "新版品牌色" });
    expect((await listChecks(app, null, { target: url, space: "shop" })).map((c) => c.id)).toEqual([other.page.id]);
  });

  it("没有规范、规范读不了、找不到空间时说清楚；指定的空间要能读", async () => {
    expect((await post({ url: "https://plain.example.test/a" })).body).toMatchObject({ state: "no-spec", space: { id: "plain" }, message: expect.stringContaining("还没有设计规范") });
    expect((await post({ url: "https://other.example.test/a", space: "bad" })).body).toMatchObject({ state: "bad-spec", spec: "broken" });
    const none = (await post({ url: "https://nowhere.example.test/" })).body;
    expect(none).toMatchObject({ state: "choose-space", reason: "none" });
    if (none.state !== "choose-space") throw new Error("no choice");
    expect(none.spaces.map((s) => s.id)).toContain("shop");
    // Picking a space for a page no site binds.
    expect((await post({ url: "https://nowhere.example.test/", space: "shop" })).body).toMatchObject({ state: "ready", space: { id: "shop" } });
    // A member reads shop but not plain; someone else reads neither.
    expect((await post({ url: "https://nowhere.example.test/", space: "plain" }, "lin")).status).toBe(403);
    expect((await post({ url: "https://shop.example.test/refund/1", space: "shop" }, "wang")).status).toBe(403);
    const lin = (await post({ url: "https://shop.example.test/refund/1", probe: collected() }, "lin")).body as Done;
    expect(lin).toMatchObject({ state: "done", space: { id: "shop" } });
    expect((await listChecks(app, ["shop"], { target: "https://shop.example.test/refund/1" }))[0].createdBy).toBe("lin");
    // Without a readable binding the site does not resolve for wang: he is asked to pick, with nothing to pick from.
    expect((await post({ url: "https://shop.example.test/refund/1" }, "wang")).body).toMatchObject({ state: "choose-space", reason: "none", spaces: [] });
  });

  it("快照按不可信输入查：形状不对、太大、不是 HTTP 页面都拒绝", async () => {
    expect((await post({ url: "https://shop.example.test/x", probe: "{" })).status).toBe(400);
    expect((await post({ url: "https://shop.example.test/x", probe: JSON.stringify({ ok: true, viewport: [1, 1], dpr: 1, root: { id: "a", children: [] } }) })).status).toBe(400);
    expect((await post({ url: "https://shop.example.test/x", probe: JSON.stringify({ ok: false, url: "x", error: "找不到根元素 #app" }) })).status).toBe(422);
    expect((await post({ url: "chrome://settings" })).status).toBe(400);
    expect(() => parseWalkProbe("x".repeat(3 * 1024 * 1024 + 1), "https://a.test/", null)).toThrow(/3 MB/);
    const big = (await post({ url: "https://shop.example.test/x", probe: "x".repeat(3 * 1024 * 1024 + 1) })).status;
    expect(big).toBe(413);
  });

  it("原型的预览页：认出场景，确认的版本有这个场景的快照时可以对照", async () => {
    mkdirSync(join(app.home, "shop-web"), { recursive: true });
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: join(app.home, "shop-web"), parentId: "shop" });
    await updateSpace(app, "shop-web", { settings: { uidesign: { repoProto: { command: "原型", sceneParam: "__mock=preset:{scene}", paths: ["src/**"] } } } });
    const baseProbe: Probe = { source: "server", url: "http://127.0.0.1:4320/pv/pvwalk1/refund/1?__mock=preset:pending", viewport: [1280, 800], dpr: 1, scene: "pending", at: now(), root: ROOT };
    const pending = saveProbe(app, null, baseProbe, "shop-web");
    const at = now();
    await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at)
      values('udpwalk1','shop','shop-web','退款撤回弹窗','加撤回入口',?,null,null,null,null,'repo','proto/udpwalk1',null,'confirmed',1,1,'pvwalk1',null,null,null,null,?,?)`, OWNER, at, at);
    await run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
      values('udv-walk1','udpwalk1',1,'abc',null,'第一版',?,'{}','[]',0,null,?,?,?,?)`,
    JSON.stringify([{ name: "pending", path: "/refund/1", url: null, opened: true, probe: pending }, { name: "failed", path: "/refund/1", url: null, opened: true }]), OWNER, at, at, at);

    const url = "http://127.0.0.1:4320/pv/pvwalk1/refund/1?__mock=preset:pending";
    const ready = (await post({ url })).body;
    expect(ready).toMatchObject({ state: "ready", space: { id: "shop-web" }, spec: "example-shop", scene: "pending", target: `${walkTarget(url, "pending")}`,
      proto: { id: "udpwalk1", confirmedVersion: 1, scene: "pending", baseline: "proto:udpwalk1:pending" } });
    expect((await post({ url: url.replace("pending", "failed") })).body).toMatchObject({ proto: { baseline: null, why: expect.stringContaining("没有存页面快照") } });

    // The page differs from the confirmed version: the title moved to another colour.
    const changed = node("n0", { sel: "body", tag: "body", children: [node("card", { sel: "body > div.refund-card", style: { pad: [16, 16, 16, 16] }, children: [
      node("title", { sel: "body > div.refund-card > h3", tag: "h3", text: "申请退款", style: { color: "#1F2328", fontSize: 16, fontWeight: 600, lineHeight: 22 } }),
    ] })] });
    const done = (await post({ url, probe: collected(changed, url), baseline: "proto:udpwalk1:pending" })).body as Done;
    expect(done.compare).toMatchObject({ baseline: "proto:udpwalk1:1:pending", outcome: expect.any(String) });
    expect(done.findings.some((f) => f.kind === "compare")).toBe(true);
    expect((await listChecks(app, null, { kind: "compare", space: "shop-web" }))[0]).toMatchObject({ id: done.compare!.id, baseline: "proto:udpwalk1:1:pending", scene: "pending" });
    // A baseline that does not read: the page check stands, the reason comes back.
    const missing = (await post({ url, probe: collected(changed, url), baseline: "proto:udpwalk1:nosuch" })).body as Done;
    expect(missing.state).toBe("done");
    expect(missing.compare).toBeUndefined();
    expect(missing.compareError).toContain("没有场景 nosuch");

    // Standalone pages use the playground's state parameter even in a workspace with its own repoProto.
    await updateSpace(app, "shop", { settings: { uidesign: { spec: "example-shop", playground: { space: "shop-web", stateParam: "mode" } } } });
    await run(app.db, "update uidesign_protos set carrier = 'page' where id = 'udpwalk1'");
    for (const space of [undefined, "shop"]) {
      const page = (await post({ url: url.replace("__mock=preset:", "mode="), space })).body;
      expect(page).toMatchObject({ state: "ready", scene: "pending", proto: { baseline: "proto:udpwalk1:pending" } });
    }
  });
});
