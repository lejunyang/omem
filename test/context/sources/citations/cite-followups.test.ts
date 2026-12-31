import { seqMap } from "../../../../src/core/seq.ts";
import { afterAll, describe, expect, it } from "vitest";
import { scheduleMemoryReview, staleBrief } from "../../../../src/kernel/agent/jobs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { now } from "../../../../src/core/util.ts";
import { offer } from "../../../../src/context/shared/batch-results.ts";
import { markReviewed } from "../../../../src/context/memory/quality.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { anchorHolder, citedForReview, holderAnchors } from "../../../../src/context/sources/links/cite-anchors.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { pagesToCheck } from "../../../../src/context/wiki/upkeep.ts";
import { pageBase, confirmPage, listPages, pageContext, staleDetail, writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };

const refund = ["export function refund(order) {", "  if (order.paid) {", "    return issueRefund(order.id);", "  }", "  return null;", "}"].join("\n");
const code = async (uri: string, text: string) => (await upsertSource(app, { spaceId: "shop", kind: "code", uri, title: uri, text })).id;
const doc = async (uri: string, text: string) => (await upsertSource(app, { spaceId: "shop", kind: "doc", uri, title: "退款规则", text })).id;
const stale = async (slug: string) => (await listPages(app, "shop")).find((p) => p.slug === slug)!.staleSources;
const page = (slug: string, body: string) => writePage(app, "shop", slug, { meta: { title: slug }, body }, { base: pageBase(app, "shop", slug), actor: "agent", message: "test" });
const memReview = async () => (await all<{ input: string }>(app.db, "select input from runs where kind = 'memory-review' order by created_at")).map((r) => JSON.parse(r.input) as { cited?: string[] });

describe("wiki pages follow their anchors", () => {
  it("a page whose cited code only moved is not stale; an edited passage makes it stale and the lint brief shows both versions", async () => {
    const id = await code("src/refund.ts", refund);
    await page("flows/refund", `已支付订单直接退款，见 [退款](src:${id}#L2-L4)。`);
    expect(await stale("flows/refund")).toBe(0);

    // Lines inserted above: the file's hash changed, the cited passage only moved.
    await code("src/refund.ts", `// 退款入口\n\n${refund}`);
    expect(await stale("flows/refund")).toBe(0);
    expect(await staleDetail(app, "shop")).toEqual([]);
    expect((await pageContext(app, "shop", "flows/refund")).sources[0].stale).toBe(false);

    // The cited passage itself changed.
    await code("src/refund.ts", `// 退款入口\n\n${refund.replace("order.paid", "order.status === 'paid'")}`);
    expect(await stale("flows/refund")).toBe(1);
    expect((await pageContext(app, "shop", "flows/refund")).sources[0].stale).toBe(true);
    expect((await pagesToCheck(app, "shop", Date.now() + 3_600_000)).map((p) => p.slug)).toEqual(["flows/refund"]);
    const brief = await staleBrief(app, `shop/flows/refund`, "src/refund.ts", "owner");
    expect(brief).toContain(`src:${id}#L2-L4`);
    expect(brief).toContain("引用时");
    expect(brief).toContain("if (order.paid)");
    expect(brief).toContain("现在这几行");

    // Checked and still holds: anchored again at the lines it names, no longer stale.
    await confirmPage(app, "shop", "flows/refund");
    expect(await stale("flows/refund")).toBe(0);
    expect((await holderAnchors(app, "page:shop/flows/refund"))[0]).toMatchObject({ state: "same", line_start: 2, line_end: 4 });
  });

  it("a page rewritten after its passage changed is not stale any more; a page without anchors falls back to the file hash", async () => {
    const id = await doc("https://tenant.larkoffice.com/docx/rules", "# 退款规则\n\n已支付订单可退款。\n未支付订单关闭即可。");
    await page("rules", `已支付订单可退款（[规则](src:${id}#L3)）。`);
    await doc("https://tenant.larkoffice.com/docx/rules", "# 退款规则\n\n已支付订单七天内可退款。\n未支付订单关闭即可。");
    expect(await stale("rules")).toBe(1);
    await page("rules", `已支付订单七天内可退款（[规则](src:${id}#L3)）。`);
    expect(await stale("rules")).toBe(0);

    // No anchor (written before anchors existed): any change of the file counts, as before.
    await run(app.db, "delete from cite_anchors where holder = 'page:shop/rules'");
    await doc("https://tenant.larkoffice.com/docx/rules", "# 退款规则\n\n已支付订单七天内可退款。\n未支付订单关闭即可。\n\n附：示例。");
    expect(await stale("rules")).toBe(1);
  });
});

describe("memories citing a changed passage go back to review", () => {
  it("is queued once with the change, within the day's allowance, and kept memories are anchored again", async () => {
    await createSpace(app, { id: "ops", name: "示例运维", kind: "project" });
    const lines = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 条：退款超过 ${i + 1} 天需要人工复核。`);
    const id = (await upsertSource(app, { spaceId: "ops", kind: "doc", uri: "https://tenant.larkoffice.com/docx/ops", title: "退款手册", text: lines.join("\n") })).id;
    const mems = await seqMap(lines, (_, i) => remember(app, { spaceId: "ops", kind: "fact", content: `退款超过 ${i + 1} 天要人工复核（src:${id}#L${i + 1}）`, sourceRefs: [`src:${id}#L${i + 1}`], createdBy: "agent" }));
    for (const m of mems) await markReviewed(app, m.id, "keep", "有来源", { agentProfile: "test" });
    // Nothing changed yet.
    expect(await citedForReview(app, 100, "ops")).toEqual([]);

    // Every passage edited.
    await upsertSource(app, { spaceId: "ops", kind: "doc", uri: "https://tenant.larkoffice.com/docx/ops", title: "退款手册", text: lines.map((l) => l.replace("人工复核", "主管审批")).join("\n") });
    expect(await citedForReview(app, 100, "ops")).toHaveLength(30);

    await run(app.db, "delete from runs where kind = 'memory-review'");
    const [review] = await scheduleMemoryReview(app);
    const first = await memReview();
    expect(first).toHaveLength(1);
    expect(first[0].cited).toHaveLength(20);
    // The day's allowance is spent: nothing more today, even once that run is out of the way.
    await run(app.db, "update runs set status = 'done' where kind = 'memory-review'");
    await scheduleMemoryReview(app);
    expect(await memReview()).toHaveLength(1);

    // Kept on review: anchored again at its lines, not queued again until the passage changes again.
    const kept = first[0].cited![0];
    await run(app.db, "update runs set status = 'running' where id = ?", review.id);
    await offer(app, { kind: "memory-review", runId: review.id, spaceId: "ops" }, [{ id: kept, version: "changed" }]);
    await callTool({ ...ctx, runId: review.id, role: "memory-reviewer", spaceId: "ops" }, "review_memories", { verdicts: [{ memory_id: kept, verdict: "keep", reason: "照新材料仍成立" }] });
    await run(app.db, "update runs set status = 'done' where id = ?", review.id);
    expect((await holderAnchors(app, `mem:${kept}`))[0]).toMatchObject({ state: "same" });
    expect((await citedForReview(app, 100, "ops")).map((c) => c.id)).not.toContain(kept);
    // Reviewed without changing anything (left without a verdict and marked unclear): not queued again either.
    const left = first[0].cited![1];
    await markReviewed(app, left, "unclear", "复核没有给出结论", { agentProfile: "test" });
    expect((await citedForReview(app, 100, "ops")).map((c) => c.id)).not.toContain(left);

    // A day later the rest get their turn.
    await run(app.db, "update runs set created_at = ? where kind = 'memory-review'", new Date(Date.now() - 2 * 86_400_000).toISOString());
    await scheduleMemoryReview(app);
    const second = (await memReview()).at(-1)!;
    expect(second.cited).toHaveLength(20);
    expect(second.cited).not.toContain(kept);

    // The daily allowance spans batches. A single review still respects the configured per-run limit.
    app.config.memory.review.batch = 2;
    await run(app.db, "update runs set status='done', created_at=? where kind='memory-review'", new Date(Date.now() - 2 * 86_400_000).toISOString());
    const [small] = await scheduleMemoryReview(app);
    expect(small.input.cited).toHaveLength(2);
  });
});

describe("profile facts", () => {
  it("a fact whose cited passage changed is marked stale", async () => {
    const id = await doc("https://tenant.larkoffice.com/docx/duty", "# 值班\n\n小王负责退款值班。\n小林负责发货。");
    const at = now();
    await run(app.db, `insert into profile_facts(id,subject,aspect,topic,text,refs,run_id,"by",item_id,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?)`,
      "pf_demo", "person:xiaowang", "role", null, "负责退款值班", JSON.stringify([`src:${id}#L3`]), null, "agent", null, at, at);
    await anchorHolder(app, "pf:pf_demo");
    await doc("https://tenant.larkoffice.com/docx/duty", "# 值班\n\n更新：\n\n小王负责退款值班。\n小林负责发货。");
    expect((await one<{ stale_at: string | null }>(app.db, "select stale_at from profile_facts where id = 'pf_demo'"))!.stale_at).toBeNull();
    await doc("https://tenant.larkoffice.com/docx/duty", "# 值班\n\n更新：\n\n小林负责退款值班。\n小林负责发货。");
    expect((await one<{ stale_at: string | null }>(app.db, "select stale_at from profile_facts where id = 'pf_demo'"))!.stale_at).not.toBeNull();
  });
});
