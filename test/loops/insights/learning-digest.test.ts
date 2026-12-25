import { describe, expect, it } from "vitest";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { learningDigest, learningDigestDue } from "../../../src/loops/insights/learning-digest.ts";
import { testApp } from "../../helpers.ts";

const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

describe("学到了什么", () => {
  it("sends nothing when nothing changed, then one notice with counts, the lines that matter and links", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    expect(await learningDigestDue(app)).toBeNull();

    const at = ago(2);
    const nom = (id: string, kind: string, status: string, conclusion: string, result: string[] = []) =>
      run(app.db, `insert into distill_nominations(id, kind, conclusion, why, space_id, origin_space, refs, existing, status, note, origin, result, created_at, updated_at)
        values(?,?,?,'','shop','shop','[]','{}',?,'','sweep',?,?,?)`, id, kind, conclusion, status, JSON.stringify(result), at, at);
    await nom("dn1", "method", "written", "退款失败先查售后后台的单据状态", ["skill:refund-diagnosis"]);
    await nom("dn2", "experience", "merged", "退款需要先核对售后单", ["mem:m1"]);
    for (let i = 0; i < 9; i++) await nom(`dd${i}`, "data", "written", `退款表第 ${i} 个字段的口径`, [`src:s${i}`]);
    await nom("dn3", "knowledge", "pending", "退款单状态的含义");
    await nom("dn4", "case", "owner", "私聊里的一次排查");
    await remember(app, { spaceId: "shop", kind: "experience", subject: "退款排查先看售后单", content: "退款失败时先看售后单状态，再看支付回调。", sourceRefs: [] });
    await writePage(app, "shop", "cases/refund-stuck", { meta: { title: "退款卡在提交页" }, body: "正文" }, { actor: "agent" });
    await run(app.db, "insert into asks(id, user_id, kind, question, options, status, context, created_at) values('ask1', 'owner', 'choice', '技能改了', '[]', 'pending', ?, ?)",
      JSON.stringify({ handler: "behavior-change", title: "技能「refund-diagnosis」更新了", notes: [{ effect: "以前先要单号 → 现在先查售后单状态" }] }), at);

    const d = (await learningDigest(app, ago(24)))!;
    expect(d.counts).toMatchObject({ written: 11, changes: 1, pages: 1 });
    expect(d.body).toContain("查法：退款失败先查售后后台的单据状态 → [refund-diagnosis](#/agents?tab=skills&name=refund-diagnosis)");
    expect(d.body).toContain("数据口径写成或并入 9 条");
    expect(d.body).not.toContain("退款表第 3 个字段");
    expect(d.body).toContain("还在等写的：知识点 1");
    expect(d.body).toContain("[技能「refund-diagnosis」更新了](#/ui/ask1)：以前先要单号 → 现在先查售后单状态");
    expect(d.body).toContain("[退款卡在提交页](#/wiki/shop/cases/refund-stuck)");
    expect(d.body).not.toContain("等你看");
    expect(d.title).toContain("改了 1 处做法");

    const n = (await learningDigestDue(app))!;
    expect(n).toBeTruthy();
    // The next morning covers only what came after.
    expect(await learningDigestDue(app)).toBeNull();
    expect(await all(app.db, "select id from notifications where title like 'omem 学到了什么%'")).toHaveLength(1);
  });
});
