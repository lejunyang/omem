import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { recordCheck, updateFindings } from "../../../src/loops/uidesign/checks.ts";
import { registerUiDesignCheckRoutes } from "../../../src/loops/uidesign/http/checks.ts";
import { savePairs } from "../../../src/loops/uidesign/compare-check.ts";
import { saveProbe } from "../../../src/loops/uidesign/probe/store.ts";
import { median, statsPeriod } from "../../../src/loops/uidesign/stats.ts";
import { registerUiDesignStatsRoutes } from "../../../src/loops/uidesign/http/stats.ts";
import type { Finding, Probe, ProbeNode } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

/**
 * What the design pages read besides the lists (docs/v2/loops/ui-design.md §15): the data page's numbers
 * (`GET /api/uidesign/stats`), and on one check where a style-only delegation could go and, for a
 * comparison, its baseline and the node pairs it uses (`GET /api/uidesign/checks/:id`, `?pairs=1`).
 */
const app = await testApp();
const repoDir = mkdtempSync(join(tmpdir(), "omem-ud-stats-"));
await createSpace(app, { id: "shopbiz", name: "示例商城" });
await createSpace(app, { id: "shopweb", name: "示例商城 · 网页", rootPath: repoDir, parentId: "shopbiz" });
await createSpace(app, { id: "other", name: "别的业务" });
await createUser(app, { id: "lin", name: "小林" });
await addMember(app, "shopbiz", "lin", "editor");
await addMember(app, "shopweb", "lin", "editor");

const web = Fastify();
const who = (req: { headers: Record<string, unknown> }) => String(req.headers["x-user"] ?? OWNER);
registerUiDesignStatsRoutes(web, app, who);
registerUiDesignCheckRoutes(web, app, who);

async function brief(id: string, space: string, covered: string, overturned: boolean, leadMin: number | null, at: string) {
  await run(app.db, `insert into uidesign_briefs(id,space_id,run_id,conversation_id,chat_id,asked_by,item_id,designer,requester,title,covered,pattern,decide,body,status,ask_id,overturned,decision,asked_at,lead_ms,created_at,updated_at,decided_at)
    values(?,?,null,null,null,'客服小周',null,'lin','owner',?,?,null,null,'{}','answered',null,?,null,null,?,?,?,null)`, id, space, id, covered, overturned ? 1 : 0, leadMin === null ? null : leadMin * 60_000, at, at);
}
async function proto(id: string, space: string, carrier: string, status: string, stage: string | null, stages: unknown[], confirmed: number | null, at: string) {
  await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at,stage,stages,promote,promote_run_id)
    values(?,?,?,?,?,'owner',null,null,null,'lin',?,?,null,?,3,?,null,null,null,null,null,?,?,?,?,null,null)`, id, space, space, id, id, carrier, `proto/${id}`, status, confirmed, at, at, stage, JSON.stringify(stages));
}
const f = (id: string, extra: Partial<Finding> = {}): Finding => ({ id, rule: "spacing-scale", layer: "source", level: "error", file: "src/a.vue", line: 1, actual: "14px", status: "open", ...extra });

describe("界面设计的统计", () => {
  it("中位数和时间段", () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(statsPeriod({ from: "2026-12-01", to: "2026-12-07" })).toEqual({ from: "2026-12-01", to: "2026-12-07" });
    expect(statsPeriod({ days: 7 }, Date.parse("2026-12-10T08:00:00Z"))).toEqual({ from: "2026-12-04", to: "2026-12-10" });
    expect(() => statsPeriod({ from: "2026-12-08", to: "2026-12-01" })).toThrow();
  });

  it("数简报、原型和检查；业务空间连同它的仓库算，时间段外和读不到的空间不算", async () => {
    const base = Date.now();
    const iso = (daysAgo: number, h = 0) => new Date(base - daysAgo * 86_400_000 - h * 3_600_000).toISOString();
    await brief("b1", "shopbiz", "yes", false, 4, iso(1));
    await brief("b2", "shopbiz", "yes", true, 10, iso(2));
    await brief("b3", "shopweb", "choice", false, 30, iso(3));
    await brief("b4", "shopbiz", "no", false, null, iso(4));
    await brief("b-old", "shopbiz", "no", false, 1, iso(60));
    await brief("b-other", "other", "yes", true, 1, iso(1));
    // A repository prototype confirmed at version 2 four hours in, then migrated; a page one confirmed at 3, two hours in; one dropped.
    await proto("p1", "shopweb", "repo", "confirmed", "migrated", [{ stage: "confirmed", at: iso(5, -4), version: 2 }, { stage: "migrated", at: iso(4) }], 2, iso(5));
    await proto("p2", "shopbiz", "page", "confirmed", "confirmed", [{ stage: "confirmed", at: iso(6, -2), version: 3 }], 3, iso(6));
    await proto("p3", "shopbiz", "page", "dropped", null, [], null, iso(2));
    await proto("p-other", "other", "repo", "confirmed", "gated", [], 1, iso(1));
    await recordCheck(app, { spaceId: "shopweb", runId: null, kind: "source", target: "task:w1:T1", outcome: "blocked", findings: [f("s1")], by: "host" });
    await recordCheck(app, { spaceId: "shopweb", runId: null, kind: "source", target: "task:w1:T1", outcome: "released", findings: [f("s1")], by: "host" });
    const pg = await recordCheck(app, { spaceId: "shopweb", runId: null, kind: "page", target: "http://x/a", outcome: "errors", findings: [f("p1", { rule: "contrast", layer: "rule", file: undefined, node: ".a" }), f("p2", { rule: "contrast", layer: "rule", file: undefined, node: ".b" })], by: "owner" });
    await recordCheck(app, { spaceId: "shopweb", runId: null, kind: "compare", target: "http://x/a vs base", outcome: "warned", findings: [f("c1", { rule: "compare.style.color", layer: "style", level: "warn" })], by: "owner" });
    await recordCheck(app, { spaceId: "other", runId: null, kind: "page", target: "http://y", outcome: "errors", findings: [f("o1")], by: "owner" });
    const rows = (await web.inject({ url: `/api/uidesign/checks/${pg.id}` })).json() as { findings: { id: string }[] };
    await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, [{ id: rows.findings[0].id, status: "ignored", note: "旧页面" }]);
    await run(app.db, `insert into uidesign_spec_proposals(id,spec,space_id,file,kind,target,change,reason,evidence,guard,status,created_by,created_at)
      values('usp1','shop','shopweb','rules.yaml','exception','contrast','{}','旧页面','["uidesign-check:${pg.id}"]','g','pending','owner',?)`, now());

    const owner = (await web.inject({ url: "/api/uidesign/stats?space=shopbiz&days=30" })).json();
    expect(owner.spaces.sort()).toEqual(["shopbiz", "shopweb"]);
    expect(owner.briefs).toMatchObject({ total: 4, covered: { yes: 2, choice: 1, no: 1 }, timed: 3, leadMedianMs: 10 * 60_000, overturned: 1, overturnRate: 0.5 });
    expect(owner.protos).toMatchObject({ total: 3, carriers: { repo: 1, page: 2, figma: 0 }, dropped: 1, confirmed: 2, versionsToConfirm: 2.5, stages: { confirmed: 2, migrated: 1, integrated: 0, gated: 0 } });
    expect(owner.protos.confirmMedianMs).toBe(3 * 3_600_000);
    expect(owner.checks).toMatchObject({ source: { total: 2, blocked: 1, released: 1 }, page: { total: 1, findings: 2 }, compare: { total: 1, findings: 1 }, ignored: 1, exceptions: { total: 1, pending: 1 } });

    // Without a space: every space the person reads. The member does not read `other`.
    const all = (await web.inject({ url: "/api/uidesign/stats?days=30" })).json();
    expect(all.briefs.total).toBe(5);
    const lin = (await web.inject({ url: "/api/uidesign/stats?days=30", headers: { "x-user": "lin" } })).json();
    expect(lin.briefs.total).toBe(4);
    expect(lin.protos.stages.gated).toBe(0);
    expect((await web.inject({ url: "/api/uidesign/stats?space=other", headers: { "x-user": "lin" } })).statusCode).toBe(403);
    // A period: from/to as dates.
    const old = (await web.inject({ url: `/api/uidesign/stats?space=shopbiz&from=${iso(61).slice(0, 10)}&to=${iso(59).slice(0, 10)}` })).json();
    expect(old.briefs.total).toBe(1);
    expect((await web.inject({ url: "/api/uidesign/stats?days=0" })).statusCode).toBe(400);
  });
});

const node = (id: string, sel: string, tag: string, box: ProbeNode["box"], children: ProbeNode[] = [], extra: Partial<ProbeNode> = {}): ProbeNode => ({ id, sel, tag, box, style: {}, children, ...extra });
const probe = (url: string, root: ProbeNode): Probe => ({ source: "server", url, viewport: [1440, 900], dpr: 1, at: now(), root });

describe("一次检查给检查页的只读字段", () => {
  it("交给修复：列出能读的仓库，能不能交和为什么；检查对象的分支", async () => {
    const c = await recordCheck(app, { spaceId: "shopweb", runId: null, kind: "source", target: "work:wfix", outcome: "errors", findings: [f("x1")], by: "owner" });
    let r = (await web.inject({ url: `/api/uidesign/checks/${c.id}` })).json();
    expect(r.fix.space).toBe("shopweb");
    expect(r.fix.spaces.find((s: { id: string }) => s.id === "shopweb")).toMatchObject({ ok: false, reason: expect.stringContaining("可以改的路径") });
    await updateSpace(app, "shopweb", { settings: { uidesign: { fixPaths: ["src/**"] } } });
    r = (await web.inject({ url: `/api/uidesign/checks/${c.id}` })).json();
    expect(r.fix.spaces.find((s: { id: string }) => s.id === "shopweb")).toEqual({ id: "shopweb", name: "示例商城 · 网页", ok: true });
    // A member without uidesign.fix is told why.
    r = (await web.inject({ url: `/api/uidesign/checks/${c.id}`, headers: { "x-user": "lin" } })).json();
    expect(r.fix.spaces).toEqual([expect.objectContaining({ id: "shopweb", ok: false, reason: expect.stringContaining("uidesign.fix") })]);
    expect(r.compare).toBeUndefined();
  });

  it("对照检查：基准、对应关系存在哪；?pairs=1 列出人给的、自动配的和“没找到”的基准节点", async () => {
    const base = probe("http://127.0.0.1:5173/pv/pvaa/orders", node("e0", "body", "body", [0, 0, 1440, 900], [
      node("e1", ".filter", "form", [24, 80, 1000, 64], [
        node("e2", ".filter .query", "button", [600, 12, 72, 40], [], { text: "查询", comp: { name: "Button" } }),
        node("e3", ".filter .reset", "button", [684, 12, 56, 40], [], { text: "重置", comp: { name: "Button" } }),
      ]),
    ]));
    const page = probe("http://127.0.0.1:5173/pv/pvbb/orders", node("a0", "body", "body", [0, 0, 1440, 900], [
      node("a1", ".filter-v2", "form", [24, 80, 1000, 64], [
        node("a2", ".filter .query", "button", [600, 12, 72, 40], [], { text: "查询", comp: { name: "Button" } }),
      ]),
    ]));
    const baseId = saveProbe(app, null, base, "shopweb"), pageId = saveProbe(app, null, page, "shopweb");
    await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at)
      values('udpflt','shopbiz','shopweb','订单筛选','x','owner',null,null,null,null,'repo','proto/udpflt',null,'confirmed',3,3,null,null,null,null,null,?,?)`, now(), now());
    await savePairs(app, { spaceId: "shopweb", baseline: "proto:udpflt:default", page: "/orders", root: "body", pairs: [{ expected: ".filter", actual: ".filter-v2" }, { expected: ".gone", actual: ".filter-v2 .x" }], by: "owner" });
    const c = await recordCheck(app, {
      spaceId: "shopweb", runId: null, kind: "compare", target: "proto:udpflt#scene=default@code", outcome: "errors", probeId: pageId, baseline: "proto:udpflt:3:default", baselineProbeId: baseId,
      findings: [{ id: "cmp:compare.component.missing:e3:", rule: "compare.component.missing", layer: "component", level: "error", expected: "重置", actual: "基准里有、页面里没找到", status: "open" }], by: "host",
    });
    const plain = (await web.inject({ url: `/api/uidesign/checks/${c.id}` })).json();
    expect(plain.compare.baseline).toMatchObject({ kind: "proto", proto: "udpflt", version: 3, scene: "default", title: "订单筛选" });
    expect(plain.compare.key).toEqual({ space: "shopweb", baseline: "proto:udpflt:default", page: "/orders", root: "body" });
    expect(plain.compare.used).toBeUndefined();

    const r = (await web.inject({ url: `/api/uidesign/checks/${c.id}?pairs=1` })).json();
    expect(r.compare.kept.pairs).toEqual([
      { expected: { value: ".filter", label: "<form>", found: true }, actual: { value: ".filter-v2", label: "<form>", found: true } },
      { expected: { value: ".gone", label: ".gone", found: false }, actual: { value: ".filter-v2 .x", label: ".filter-v2 .x", found: false } },
    ]);
    expect(r.compare.used.person).toBe(1);
    expect(r.compare.used.list[0]).toMatchObject({ expected: ".filter", actual: ".filter-v2", how: "person" });
    expect(r.compare.used.list.some((p: { how: string; expected: string }) => p.how === "auto" && p.expected === ".filter .query")).toBe(true);
    expect(Object.values(r.compare.missing)).toEqual([{ id: "e3", sel: ".filter .reset", label: "重置" }]);
    // Someone who cannot read the space does not get the check at all.
    await createUser(app, { id: "wang", name: "小王" });
    expect((await web.inject({ url: `/api/uidesign/checks/${c.id}?pairs=1`, headers: { "x-user": "wang" } })).statusCode).toBe(404);
  });
});
